import axios, { AxiosError, AxiosInstance, AxiosResponse } from 'axios';
import { sleep, until, updateDotEnvString } from './lib.js';

/**
 * Forge API v2 is a JSON:API-flavoured API. Every response wraps its payload in a
 * `data` key, resource fields live under `data.attributes`, and `data.id` is a
 * string. These types describe the unwrapped, flattened shapes this module exposes
 * to the rest of the action, so callers keep working with plain objects.
 */

type Resource<T> = {
  id: string;
  type: string;
  attributes: T;
  relationships?: Record<string, { data: { id: string; type: string } | { id: string; type: string }[] | null }>;
};

type Envelope<T> = { data: T };

type Collection<T> = {
  data: T[];
  meta?: { next_cursor?: string | null; prev_cursor?: string | null; per_page?: number };
};

export type SiteStatus =
  | 'installed'
  | 'creating'
  | 'removing'
  | 'installing'
  | 'uninstalling'
  | 'deployed'
  | 'never-deployed'
  | 'deploying'
  | 'failed'
  | 'maintenance';

export type RepositoryStatus = 'installed' | 'installing' | 'removing';

export type DeploymentStatus =
  | 'cancelled'
  | 'deploying'
  | 'failed'
  | 'failed-build'
  | 'finished'
  | 'pending'
  | 'queued';

/** Deployment states that mean the deployment is over and will not progress further. */
export const TERMINAL_DEPLOYMENT_STATUSES: DeploymentStatus[] = [
  'finished',
  'failed',
  'failed-build',
  'cancelled',
];

/** Deployment states that mean the deployment did not succeed. */
export const FAILED_DEPLOYMENT_STATUSES: DeploymentStatus[] = ['failed', 'failed-build', 'cancelled'];

type OrganizationAttributes = {
  name: string;
  slug: string;
};

type ServerAttributes = {
  id: number;
  name: string;
  is_ready: boolean;
  connection_status: string | null;
};

type SiteAttributes = {
  name: string;
  status: SiteStatus;
  url: string;
  user: string;
  https: boolean;
  aliases: string[];
  deployment_status: string | null;
  quick_deploy: boolean | null;
  isolated: boolean;
  repository: { provider?: string; url?: string; branch?: string; status?: RepositoryStatus | null } | null;
  database: string | null;
};

type DomainRecordAttributes = {
  name: string;
  /** `primary` for the site's main domain, `alias` for additional domains. */
  type: string;
  status: string;
};

type CertificateAttributes = {
  type: string | null;
  request_status: string | null;
  status: string | null;
  active: boolean;
};

type DatabaseAttributes = {
  name: string;
  status: 'installing' | 'installed' | 'removing';
};

type JobAttributes = {
  name: string | null;
  command: string;
  status: string;
  user: string;
  frequency: string;
};

type BackgroundProcessAttributes = {
  command: string;
  user: string;
  directory: string | null;
  processes: number;
  status: string | null;
};

type CommandAttributes = {
  command: string;
  status: 'waiting' | 'running' | 'finished' | 'timeout' | 'failed';
  exit_code: number | null;
  error_output: string | null;
  duration: string | null;
};

type DeploymentAttributes = {
  commit: { hash?: string; author?: string; message?: string; branch?: string } | null;
  type: string | null;
  status: DeploymentStatus;
  started_at: string | null;
  ended_at: string | null;
};

/** A resource flattened to `{ id, ...attributes }`, with numeric `id` for convenience. */
type Flat<T> = T & { id: number };

export type ServerPayload = Flat<ServerAttributes>;
export type DomainRecordPayload = Flat<DomainRecordAttributes>;
export type CertificatePayload = Flat<CertificateAttributes>;
export type DatabasePayload = Flat<DatabaseAttributes>;
export type JobPayload = Flat<JobAttributes>;
export type BackgroundProcessPayload = Flat<BackgroundProcessAttributes>;
export type CommandPayload = Flat<CommandAttributes>;
export type DeploymentPayload = Flat<DeploymentAttributes>;

/**
 * Sites additionally carry `server_id`, lifted out of the JSON:API `relationships`
 * block, and a flattened `repository_status` to keep call sites readable.
 */
export type SitePayload = Flat<SiteAttributes> & {
  server_id: number;
  repository_status: RepositoryStatus | null;
};

export type WebhookPayload = { id: number; url?: string };

export class ForgeError extends Error {
  axiosError: AxiosError;
  data?: unknown;
  detail?: string;

  constructor(e: AxiosError, detail?: string) {
    super(`Forge API request failed with status code ${e.response?.status}.`);
    this.name = 'ForgeError';
    this.axiosError = e;
    this.data = e.response?.data;
    this.detail = detail;
  }
}

/** Flatten a JSON:API resource object into `{ id, ...attributes }`. */
function flatten<T>(resource: Resource<T>): Flat<T> {
  return { ...resource.attributes, id: Number(resource.id) };
}

/** Flatten a site, lifting `server_id` out of relationships and `repository.status` up a level. */
function flattenSite(resource: Resource<SiteAttributes>): SitePayload {
  const server = resource.relationships?.server?.data;

  return {
    ...flatten(resource),
    server_id: Number(server && !Array.isArray(server) ? server.id : 0),
    repository_status: resource.attributes.repository?.status ?? null,
  };
}

export class Forge {
  static #token: string;
  static #debug: number = 0;
  static #client?: AxiosInstance;
  static #organization?: string;

  /**
   * Set the organization slug explicitly. When this is not called, the slug is
   * resolved once from `GET /orgs` the first time it is needed.
   */
  static organization(organization: string) {
    this.#organization = organization;
  }

  /**
   * Resolve the organization slug, either from the explicitly configured value or
   * by looking it up. Lookup only succeeds when the token can see exactly one
   * organization, since otherwise the correct one is ambiguous.
   */
  static async resolveOrganization(): Promise<string> {
    if (this.#organization) {
      return this.#organization;
    }

    const organizations = await this.paginate<Resource<OrganizationAttributes>>('orgs');

    if (organizations.length === 0) {
      throw new Error(
        'No Forge organizations found for this API token. Ensure the token is valid and has access to at least one organization.',
      );
    }

    if (organizations.length > 1) {
      const slugs = organizations.map((organization) => organization.attributes.slug).join(', ');
      throw new Error(
        `Multiple Forge organizations found. Set the \`organization\` input to one of: ${slugs}.`,
      );
    }

    this.#organization = organizations[0].attributes.slug;

    return this.#organization;
  }

  /** Build an org-scoped path, resolving the organization slug on first use. */
  private static async org(path: string): Promise<string> {
    return `orgs/${await this.resolveOrganization()}/${path}`;
  }

  // Servers

  static async listServers() {
    return (await this.paginate<Resource<ServerAttributes>>(await this.org('servers'))).map(flatten);
  }

  static async getServer(server: number) {
    return flatten((await this.get<Envelope<Resource<ServerAttributes>>>(await this.org(`servers/${server}`))).data.data);
  }

  // Sites

  static async listSites(server: number, name?: string) {
    const sites = await this.paginate<Resource<SiteAttributes>>(
      await this.org(`servers/${server}/sites`),
      name ? { 'filter[name]': name } : {},
    );

    return sites.map(flattenSite);
  }

  /**
   * In v2 a repository is attached at creation time; there is no endpoint to
   * install one onto an existing site. Aliases are also no longer accepted here —
   * they are separate domain records created after the site exists.
   */
  static async createSite(
    server: number,
    {
      name,
      database,
      isolated = false,
      username,
      php,
      repository,
      branch,
      type = 'laravel',
    }: {
      name: string;
      database?: number;
      isolated?: boolean;
      username?: string;
      php?: string;
      repository?: string;
      branch?: string;
      type?: string;
    },
  ) {
    const site = (
      await this.post<Envelope<Resource<SiteAttributes>>>(await this.org(`servers/${server}/sites`), {
        type,
        name,
        domain_mode: 'custom',
        web_directory: '/public',
        is_isolated: isolated,
        isolated_user: username || undefined,
        database_id: database ?? undefined,
        php_version: php || undefined,
        source_control_provider: repository ? 'github' : undefined,
        repository: repository || undefined,
        branch: branch || undefined,
        install_composer_dependencies: repository ? true : undefined,
      })
    ).data.data;

    return flattenSite(site);
  }

  /** Note the org-scoped path: v2 has no `GET /servers/{server}/sites/{site}`. */
  static async getSite(server: number, site: number) {
    return flattenSite((await this.get<Envelope<Resource<SiteAttributes>>>(await this.org(`sites/${site}`))).data.data);
  }

  static async deleteSite(server: number, site: number) {
    await this.delete(await this.org(`servers/${server}/sites/${site}`));
  }

  // Domains (aliases and certificate ownership)

  static async listDomains(server: number, site: number) {
    return (
      await this.paginate<Resource<DomainRecordAttributes>>(await this.org(`servers/${server}/sites/${site}/domains`))
    ).map(flatten);
  }

  /** Aliases are separate domain records in v2 rather than a field on the site. */
  static async createDomain(server: number, site: number, name: string) {
    return flatten(
      (
        await this.post<Envelope<Resource<DomainRecordAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/domains`),
          { name, allow_wildcard_subdomains: false, www_redirect_type: 'none' },
        )
      ).data.data,
    );
  }

  // Databases

  static async listDatabases(server: number, name?: string) {
    return (
      await this.paginate<Resource<DatabaseAttributes>>(
        await this.org(`servers/${server}/database/schemas`),
        name ? { 'filter[name]': name } : {},
      )
    ).map(flatten);
  }

  /** Site creation needs a `database_id`, so the database must exist first. */
  static async createDatabase(server: number, name: string) {
    return flatten(
      (
        await this.post<Envelope<Resource<DatabaseAttributes>>>(await this.org(`servers/${server}/database/schemas`), {
          name,
        })
      ).data.data,
    );
  }

  static async deleteDatabase(server: number, database: number) {
    await this.delete(await this.org(`servers/${server}/database/schemas/${database}`));
  }

  // Deployments

  static async enableQuickDeploy(server: number, site: number) {
    await this.post(await this.org(`servers/${server}/sites/${site}/deployments/push-to-deploy`));
  }

  static async getDeployScript(server: number, site: number) {
    return (
      await this.get<Envelope<Resource<{ content: string | null; auto_source: boolean }>>>(
        await this.org(`servers/${server}/sites/${site}/deployments/script`),
      )
    ).data.data.attributes.content;
  }

  static async updateDeployScript(server: number, site: number, content: string) {
    await this.put(await this.org(`servers/${server}/sites/${site}/deployments/script`), { content });
  }

  /** Returns the created deployment so its status can be polled to completion. */
  static async deploy(server: number, site: number) {
    return flatten(
      (
        await this.post<Envelope<Resource<DeploymentAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/deployments`),
        )
      ).data.data,
    );
  }

  static async getDeployment(server: number, site: number, deployment: number) {
    return flatten(
      (
        await this.get<Envelope<Resource<DeploymentAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/deployments/${deployment}`),
        )
      ).data.data,
    );
  }

  static async getDeploymentLog(server: number, site: number, deployment: number) {
    return (
      await this.get<Envelope<Resource<{ output: string | null }>>>(
        await this.org(`servers/${server}/sites/${site}/deployments/${deployment}/log`),
      )
    ).data.data.attributes.output;
  }

  // Environment

  static async getEnvironmentFile(server: number, site: number) {
    return (
      await this.get<Envelope<Resource<{ content: string }>>>(
        await this.org(`servers/${server}/sites/${site}/environment`),
      )
    ).data.data.attributes.content;
  }

  /** The request field is `environment` in v2, not `content`. Returns 202 with no body. */
  static async updateEnvironmentFile(server: number, site: number, content: string) {
    await this.put(await this.org(`servers/${server}/sites/${site}/environment`), { environment: content });
  }

  // Scheduled jobs

  /** Site-scoped in v2, so jobs no longer need to be matched by command string. */
  static async createScheduledJob(
    server: number,
    site: number,
    command: string,
    frequency: string = 'minutely',
    user: string = 'forge',
  ) {
    return flatten(
      (
        await this.post<Envelope<Resource<JobAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/scheduled-jobs`),
          { command, frequency, user },
        )
      ).data.data,
    );
  }

  static async listScheduledJobs(server: number, site: number) {
    return (
      await this.paginate<Resource<JobAttributes>>(await this.org(`servers/${server}/sites/${site}/scheduled-jobs`))
    ).map(flatten);
  }

  static async deleteScheduledJob(server: number, site: number, job: number) {
    await this.delete(await this.org(`servers/${server}/sites/${site}/scheduled-jobs/${job}`));
  }

  // Background processes (queue workers)

  /**
   * v2 replaced site workers with server-level background processes, which take a
   * literal shell command instead of a connection/queue pair.
   */
  static async createBackgroundProcess(
    server: number,
    {
      name,
      command,
      user,
      directory,
      site,
      processes = 1,
      stopwaitsecs = 15,
    }: {
      name: string;
      command: string;
      user: string;
      directory?: string;
      site?: number;
      processes?: number;
      stopwaitsecs?: number;
    },
  ) {
    return flatten(
      (
        await this.post<Envelope<Resource<BackgroundProcessAttributes>>>(
          await this.org(`servers/${server}/background-processes`),
          {
            name,
            command,
            user,
            directory: directory || undefined,
            site_id: site ?? undefined,
            processes,
            stopwaitsecs,
          },
        )
      ).data.data,
    );
  }

  static async listBackgroundProcesses(server: number, site?: number) {
    return (
      await this.paginate<Resource<BackgroundProcessAttributes>>(
        await this.org(`servers/${server}/background-processes`),
        site ? { 'filter[site_id]': String(site) } : {},
      )
    ).map(flatten);
  }

  static async deleteBackgroundProcess(server: number, process: number) {
    await this.delete(await this.org(`servers/${server}/background-processes/${process}`));
  }

  // Certificates

  /** Certificates hang off a domain record in v2, so `domain` is a domain record ID. */
  static async createCertificate(server: number, site: number, domain: number) {
    return flatten(
      (
        await this.post<Envelope<Resource<CertificateAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/domains/${domain}/certificates`),
          { type: 'letsencrypt', enable: true },
        )
      ).data.data,
    );
  }

  static async installCertificate(
    server: number,
    site: number,
    domain: number,
    certificate: string,
    key: string,
  ) {
    return flatten(
      (
        await this.post<Envelope<Resource<CertificateAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/domains/${domain}/certificates`),
          { type: 'existing', enable: true, existing: { certificate, key } },
        )
      ).data.data,
    );
  }

  static async cloneCertificate(server: number, site: number, domain: number, certificate: number) {
    return flatten(
      (
        await this.post<Envelope<Resource<CertificateAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/domains/${domain}/certificates`),
          { type: 'clone', enable: true, clone: { certificate_id: certificate } },
        )
      ).data.data,
    );
  }

  /** Site-level certificate list, which is not paginated in v2. */
  static async listCertificates(server: number, site: number) {
    return (
      await this.get<Collection<Resource<CertificateAttributes>>>(
        await this.org(`servers/${server}/sites/${site}/certificates`),
      )
    ).data.data.map(flatten);
  }

  static async getCertificate(server: number, site: number, domain: number, certificate: number) {
    return flatten(
      (
        await this.get<Envelope<Resource<CertificateAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/domains/${domain}/certificates/${certificate}`),
        )
      ).data.data,
    );
  }

  /** Activation is an action in v2: `POST .../certificates/{id}/actions` with `enable`. */
  static async activateCertificate(server: number, site: number, domain: number, certificate: number) {
    await this.post(
      await this.org(`servers/${server}/sites/${site}/domains/${domain}/certificates/${certificate}/actions`),
      { action: 'enable' },
    );
  }

  // Commands

  static async runCommand(server: number, site: number, command: string) {
    return flatten(
      (
        await this.post<Envelope<Resource<CommandAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/commands`),
          { command },
        )
      ).data.data,
    );
  }

  static async getCommand(server: number, site: number, command: number) {
    return flatten(
      (
        await this.get<Envelope<Resource<CommandAttributes>>>(
          await this.org(`servers/${server}/sites/${site}/commands/${command}`),
        )
      ).data.data,
    );
  }

  /** Command output is a separate request in v2. */
  static async getCommandOutput(server: number, site: number, command: number) {
    return (
      await this.get<Envelope<Resource<{ output: string | null }>>>(
        await this.org(`servers/${server}/sites/${site}/commands/${command}/output`),
      )
    ).data.data.attributes.output;
  }

  // Webhooks

  static async createWebhook(server: number, site: number, url: string) {
    return flatten(
      (
        await this.post<Envelope<Resource<{ url?: string }>>>(
          await this.org(`servers/${server}/sites/${site}/webhooks`),
          { url },
        )
      ).data.data,
    );
  }

  static token(token: string) {
    this.#token = token;
  }

  static debug(debug: number = 1) {
    this.#debug = debug;
  }

  private static client() {
    if (this.#client === undefined) {
      this.#client = axios.create({
        baseURL: 'https://forge.laravel.com/api/',
        headers: {
          'User-Agent': 'bakerkretzmar/laravel-deploy-preview@v2',
          'Authorization': `Bearer ${this.#token}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
      });
      this.#client.interceptors.request.use((config) => {
        if (this.#debug > 0) {
          console.log(`> ${config.method?.toUpperCase()} /${config.url}`);
          if (this.#debug > 1 && config.data) {
            console.log(config.data);
          }
        }
        return config;
      });
      this.#client.interceptors.response.use(
        (response) => {
          if (this.#debug > 0) {
            console.log(
              `< ${response.config.method?.toUpperCase()} /${response.config.url} ${response.status} ${
                response.statusText
              }`,
            );
            if (this.#debug > 1 && response.data) {
              console.log(response.data);
            }
          }
          return response;
        },
        async (error) => {
          if (error.response?.status === 429) {
            // v2 documents a 60 request/minute limit and returns the reset time,
            // so wait for it rather than guessing.
            const reset = Number(error.response.headers?.['x-ratelimit-reset']);
            const wait = Number.isFinite(reset) && reset > 0 ? Math.min(reset, 60) : 1;
            if (this.#debug > 0) {
              console.warn(`Rate-limited by Forge API, retrying in ${wait} second(s)...`);
            }
            await sleep(wait);
            return this.#client!.request(error.config);
          }
          let detail = undefined;
          if (
            error.response?.status === 404 &&
            /sites\/\d+\/domains\/\d+\/certificates\/\d+/.test(error.response?.config?.url)
          ) {
            const [, server, site] = error.response.config.url.match(/servers\/(\d+)\/sites\/(\d+)/);
            detail = `A previously requested SSL certificate was not found. This may mean that automatically obtaining and installing a Let’s Encrypt certificate failed. Please review any error output in your Forge dashboard and then try again: https://forge.laravel.com/servers/${server}/sites/${site}.`;
          }
          if (error.response?.status === 403) {
            detail =
              'The Forge API token was rejected. Forge API v2 tokens are scoped, so ensure the token has all of the scopes this action requires. See the action README for the full list.';
          }
          if (this.#debug > 0) {
            console.log(
              `< ${error.response?.config.method.toUpperCase()} /${error.response?.config.url} ${error.response?.status} ${
                error.response?.statusText
              }`,
            );
            if ((this.#debug > 1 || error.response?.status === 422) && error.response?.data) {
              console.log(error.response.data);
            }
          }
          return Promise.reject(new ForgeError(error, detail));
        },
      );
    }
    return this.#client;
  }

  /**
   * Follow v2's cursor pagination to completion. Collections default to 30 items
   * per page, so single-page requests would silently truncate.
   */
  private static async paginate<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
    const results: T[] = [];
    let cursor: string | undefined = undefined;

    do {
      const response: AxiosResponse<Collection<T>> = await this.get<Collection<T>>(path, {
        ...params,
        'page[size]': '100',
        ...(cursor ? { 'page[cursor]': cursor } : {}),
      });
      results.push(...response.data.data);
      cursor = response.data.meta?.next_cursor ?? undefined;
    } while (cursor);

    return results;
  }

  private static get<T = any>(path: string, params: object = {}) {
    return this.client().get<any, AxiosResponse<T, any>, any>(path, { params });
  }

  private static post<T = any>(path: string, data: object = {}) {
    return this.client().post<any, AxiosResponse<T, any>, object>(path, data);
  }

  private static put<T = any>(path: string, data: object) {
    return this.client().put<any, AxiosResponse<T, any>, object>(path, data);
  }

  private static delete<T = any>(path: string) {
    return this.client().delete<any, AxiosResponse<T, any>, any>(path);
  }
}

export class Site {
  id: number;
  server_id: number;
  name: string;
  status: SiteStatus | null;
  repository_status: RepositoryStatus | null;
  quick_deploy: boolean | null;
  deployment_status: string | null;
  user: string;

  certificate_id?: number;
  domain_id?: number;

  constructor(data: SitePayload) {
    this.id = data.id;
    this.server_id = data.server_id;
    this.name = data.name;
    this.status = data.status;
    this.repository_status = data.repository_status;
    this.quick_deploy = data.quick_deploy;
    this.deployment_status = data.deployment_status;
    this.user = data.user;
  }

  /**
   * Creates the site, including its repository. v2 has no endpoint to attach a
   * repository afterwards, so the repo details are part of this request and the
   * repository install is awaited here too.
   */
  static async create(
    server: number,
    {
      name,
      database,
      aliases,
      isolated = false,
      username,
      php,
      repository,
      branch,
    }: {
      name: string;
      database?: number;
      aliases?: string[];
      isolated?: boolean;
      username?: string;
      php?: string;
      repository?: string;
      branch?: string;
    },
  ) {
    let site = await Forge.createSite(server, {
      name,
      database,
      isolated,
      username,
      php,
      repository,
      branch,
    });

    await until(
      () => {
        if (site.status === 'failed') {
          throw new Error(`Forge failed to install the site '${name}'. Check the Forge dashboard for details.`);
        }
        return site.status === 'installed' || site.status === 'never-deployed' || site.status === 'deployed';
      },
      async () => (site = await Forge.getSite(server, site.id)),
    );

    const instance = new Site(site);

    for (const alias of aliases ?? []) {
      await Forge.createDomain(server, site.id, alias);
    }

    return instance;
  }

  /**
   * Waits for the repository attached at creation time to finish installing.
   * v2 exposes this as `repository.status` on the site resource.
   */
  async waitForRepository() {
    await until(
      () => this.repository_status !== 'installing',
      async () => this.refetch(),
      3,
    );
  }

  async setEnvironmentVariables(variables: Record<string, string | undefined>) {
    const env = await Forge.getEnvironmentFile(this.server_id, this.id);
    await Forge.updateEnvironmentFile(this.server_id, this.id, updateDotEnvString(env, variables));
  }

  async installScheduler() {
    await Forge.createScheduledJob(
      this.server_id,
      this.id,
      `php /home/${this.user || 'forge'}/${this.name}/artisan schedule:run`,
      'minutely',
      this.user || 'forge',
    );
  }

  /** Site-scoped in v2, so every job returned belongs to this site already. */
  async uninstallScheduler() {
    const jobs = await Forge.listScheduledJobs(this.server_id, this.id);
    await Promise.all(jobs.map((job) => Forge.deleteScheduledJob(this.server_id, this.id, job.id)));
  }

  /**
   * v2 background processes take a literal command rather than a connection name,
   * so the `queue:work` invocation is assembled here.
   */
  async installWorker(connection: string, queue: string | undefined) {
    const user = this.user || 'forge';
    const directory = `/home/${user}/${this.name}`;
    const command = [
      'php artisan queue:work',
      connection,
      queue ? `--queue=${queue}` : '',
      '--sleep=3',
      '--tries=3',
    ]
      .filter(Boolean)
      .join(' ');

    await Forge.createBackgroundProcess(this.server_id, {
      name: `${this.name} queue worker`,
      command,
      user,
      directory,
      site: this.id,
      processes: 1,
      stopwaitsecs: 15,
    });
  }

  async uninstallWorkers() {
    const processes = await Forge.listBackgroundProcesses(this.server_id, this.id);
    await Promise.all(processes.map((process) => Forge.deleteBackgroundProcess(this.server_id, process.id)));
  }

  async prependToDeployScript(prepend: string) {
    const script = await Forge.getDeployScript(this.server_id, this.id);
    await Forge.updateDeployScript(this.server_id, this.id, `${prepend}\n${script ?? ''}`);
  }

  async appendToDeployScript(append: string) {
    const script = await Forge.getDeployScript(this.server_id, this.id);
    await Forge.updateDeployScript(this.server_id, this.id, `${script ?? ''}\n${append}`);
  }

  /** Certificates are created against a domain record, so resolve and cache its ID. */
  private async domainId() {
    if (this.domain_id === undefined) {
      const domains = await Forge.listDomains(this.server_id, this.id);
      const domain = domains.find((d) => d.type === 'primary') ?? domains.find((d) => d.name === this.name);

      if (!domain) {
        throw new Error(`Could not find a domain record for site '${this.name}'.`);
      }

      this.domain_id = domain.id;
    }

    return this.domain_id;
  }

  async createCertificate() {
    this.certificate_id = (await Forge.createCertificate(this.server_id, this.id, await this.domainId())).id;
  }

  async installCertificate(certificate: string, key: string) {
    this.certificate_id = (
      await Forge.installCertificate(this.server_id, this.id, await this.domainId(), certificate, key)
    ).id;
  }

  async cloneCertificate(certificate: number) {
    this.certificate_id = (
      await Forge.cloneCertificate(this.server_id, this.id, await this.domainId(), certificate)
    ).id;
  }

  /**
   * Certificates are requested with `enable: true`, so Forge activates them once
   * installation finishes. This waits for that to happen, and only issues an
   * explicit enable action if the certificate installed without becoming active.
   */
  async ensureCertificateActivated() {
    if (!this.certificate_id) {
      return;
    }

    const cert_id = this.certificate_id;
    const domain_id = await this.domainId();
    let certificate = await Forge.getCertificate(this.server_id, this.id, domain_id, cert_id);
    let requested = false;

    await until(
      () => certificate.active,
      async () => {
        if (certificate.status === 'installed' && !certificate.active && !requested) {
          requested = true;
          await Forge.activateCertificate(this.server_id, this.id, domain_id, cert_id);
        }
        certificate = await Forge.getCertificate(this.server_id, this.id, domain_id, cert_id);
      },
    );
  }

  async enableQuickDeploy() {
    await Forge.enableQuickDeploy(this.server_id, this.id);
  }

  /**
   * Triggers a deployment and waits for it to reach a terminal state. v2 returns a
   * deployment ID, so unlike v1 this can tell success from failure and surfaces
   * the deployment log when the deploy fails.
   */
  async deploy() {
    let deployment = await Forge.deploy(this.server_id, this.id);

    await until(
      () => TERMINAL_DEPLOYMENT_STATUSES.includes(deployment.status),
      async () => (deployment = await Forge.getDeployment(this.server_id, this.id, deployment.id)),
    );

    if (FAILED_DEPLOYMENT_STATUSES.includes(deployment.status)) {
      let log: string | null = null;
      try {
        log = await Forge.getDeploymentLog(this.server_id, this.id, deployment.id);
      } catch {
        // The log is best-effort context; the deployment failure itself is what matters.
      }

      throw new Error(
        `Deployment failed with status '${deployment.status}'.${log ? `\n\nDeployment log:\n${log}` : ''}`,
      );
    }

    return deployment;
  }

  async createWebhook(url: string) {
    await Forge.createWebhook(this.server_id, this.id, url);
  }

  async deleteDatabase(name: string) {
    const database = (await Forge.listDatabases(this.server_id, name)).find((db) => db.name === name);
    if (database) {
      await Forge.deleteDatabase(this.server_id, database.id);
    }
  }

  async delete() {
    await Forge.deleteSite(this.server_id, this.id);
  }

  async refetch() {
    const data = await Forge.getSite(this.server_id, this.id);
    this.id = data.id;
    this.server_id = data.server_id;
    this.name = data.name;
    this.status = data.status;
    this.repository_status = data.repository_status;
    this.quick_deploy = data.quick_deploy;
    this.deployment_status = data.deployment_status;
    this.user = data.user;
  }
}
