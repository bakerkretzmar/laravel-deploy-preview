// Verifies the Forge API v2 request flow end to end with a mocked HTTP layer:
// asserts that every path is org-scoped, that payload field names match the v2
// schema, and that endpoints removed in v2 are no longer called. This catches
// path/payload regressions without needing a live Forge token.
import { describe, expect, test, vi } from 'vitest';

const requests: { method: string; url: string; data?: any; params?: any }[] = [];

/** Toggles whether site lookups find an existing site (destroy needs one, create must not). */
let siteExists = false;

function jsonapi(id: number, type: string, attributes: any, relationships?: any) {
  return { data: { id: String(id), type, attributes, ...(relationships ? { relationships } : {}) } };
}

const SERVER = 60041;
const SITE = 500;
const DB = 900;
const DOMAIN = 700;
const CERT = 800;
const DEPLOYMENT = 950;

const siteAttrs = {
  name: 'my-branch.qa-1.acme.dev',
  status: 'installed',
  url: 'https://my-branch.qa-1.acme.dev',
  user: 'forge',
  https: true,
  aliases: [],
  deployment_status: null,
  quick_deploy: true,
  isolated: false,
  repository: { provider: 'github', branch: 'my-branch', status: 'installed' },
  database: 'my_branch',
};

function handle(method: string, url: string, data?: any, params?: any) {
  requests.push({ method, url, data, params });

  // Organization resolution
  if (url === 'orgs') {
    return { data: { data: [{ id: '1', type: 'organizations', attributes: { name: 'Acme', slug: 'acme-inc' } }] } };
  }
  // Site lookup (list)
  if (/^orgs\/acme-inc\/servers\/\d+\/sites$/.test(url) && method === 'get') {
    return {
      data: {
        data: siteExists
          ? [{ id: String(SITE), type: 'sites', attributes: siteAttrs, relationships: { server: { data: { id: String(SERVER), type: 'servers' } } } }]
          : [],
        meta: { next_cursor: null },
      },
    };
  }
  // Database list
  if (/database\/schemas$/.test(url) && method === 'get') {
    return {
      data: {
        data: siteExists ? [{ id: String(DB), type: 'databases', attributes: { name: 'my_branch', status: 'installed' } }] : [],
        meta: { next_cursor: null },
      },
    };
  }
  // Database create
  if (/database\/schemas$/.test(url) && method === 'post') {
    return { data: jsonapi(DB, 'databases', { name: data.name, status: 'installed' }) };
  }
  // Site create
  if (/servers\/\d+\/sites$/.test(url) && method === 'post') {
    return {
      data: jsonapi(SITE, 'sites', siteAttrs, { server: { data: { id: String(SERVER), type: 'servers' } } }),
    };
  }
  // Single site fetch (org-scoped)
  if (/^orgs\/acme-inc\/sites\/\d+$/.test(url)) {
    return {
      data: jsonapi(SITE, 'sites', siteAttrs, { server: { data: { id: String(SERVER), type: 'servers' } } }),
    };
  }
  // Domains list
  if (/domains$/.test(url) && method === 'get') {
    return {
      data: {
        data: [{ id: String(DOMAIN), type: 'domainRecords', attributes: { name: siteAttrs.name, type: 'primary', status: 'enabled' } }],
        meta: { next_cursor: null },
      },
    };
  }
  // Domains create (aliases)
  if (/domains$/.test(url) && method === 'post') {
    return { data: jsonapi(701, 'domainRecords', { name: data.name, type: 'alias', status: 'enabled' }) };
  }
  // Certificate create
  if (/domains\/\d+\/certificates$/.test(url) && method === 'post') {
    return { data: jsonapi(CERT, 'certificates', { type: data.type, request_status: 'created', status: 'installed', active: true }) };
  }
  // Certificate fetch
  if (/domains\/\d+\/certificates\/\d+$/.test(url)) {
    return { data: jsonapi(CERT, 'certificates', { type: 'letsencrypt', request_status: 'created', status: 'installed', active: true }) };
  }
  // Environment
  if (/environment$/.test(url) && method === 'get') {
    return { data: jsonapi(SITE, 'environment', { content: 'APP_ENV=production\nDB_DATABASE=old\n' }) };
  }
  if (/environment$/.test(url) && method === 'put') {
    return { data: '' };
  }
  // Deploy script
  if (/deployments\/script$/.test(url) && method === 'get') {
    return { data: jsonapi(SITE, 'deploymentScripts', { content: 'php artisan migrate --force', auto_source: true }) };
  }
  if (/deployments\/script$/.test(url) && method === 'put') {
    return { data: jsonapi(SITE, 'deploymentScripts', { content: data.content, auto_source: true }) };
  }
  // Scheduled jobs
  if (/scheduled-jobs$/.test(url) && method === 'post') {
    return { data: jsonapi(1000, 'scheduledJobs', { name: null, command: data.command, status: 'installed', user: data.user, frequency: data.frequency }) };
  }
  // Background processes
  if (/background-processes$/.test(url) && method === 'post') {
    return { data: jsonapi(1100, 'backgroundProcesses', { command: data.command, user: data.user, directory: data.directory, processes: data.processes, status: 'running' }) };
  }
  // push-to-deploy
  if (/push-to-deploy$/.test(url)) {
    return { data: '' };
  }
  // Deploy trigger
  if (/sites\/\d+\/deployments$/.test(url) && method === 'post') {
    return { data: jsonapi(DEPLOYMENT, 'deployments', { commit: { hash: 'abc123' }, type: 'manual', status: 'finished', started_at: null, ended_at: null }) };
  }
  // Deployment fetch
  if (/deployments\/\d+$/.test(url) && method === 'get') {
    return { data: jsonapi(DEPLOYMENT, 'deployments', { commit: { hash: 'abc123' }, type: 'manual', status: 'finished', started_at: null, ended_at: null }) };
  }
  // Webhooks
  if (/webhooks$/.test(url) && method === 'post') {
    return { data: jsonapi(1200, 'webhooks', { url: data.url }) };
  }
  // Site delete
  if (/servers\/\d+\/sites\/\d+$/.test(url) && method === 'delete') {
    return { data: '' };
  }
  if (/database\/schemas\/\d+$/.test(url) && method === 'delete') {
    return { data: '' };
  }

  throw new Error(`Unhandled request: ${method.toUpperCase()} ${url}`);
}

vi.mock('axios', () => {
  const client = {
    interceptors: { request: { use: () => {} }, response: { use: () => {} } },
    get: (url: string, config?: any) => Promise.resolve(handle('get', url, undefined, config?.params)),
    post: (url: string, data?: any) => Promise.resolve(handle('post', url, data)),
    put: (url: string, data?: any) => Promise.resolve(handle('put', url, data)),
    delete: (url: string) => Promise.resolve(handle('delete', url)),
  };
  return { default: { create: () => client } };
});

describe('v2 request flow', () => {
  test('createPreview issues correct v2 paths and payloads', async () => {
    const { createPreview } = await import('../../src/action');
    const { Forge } = await import('../../src/forge');

    Forge.token('fake-token');

    const result = await createPreview({
      branch: 'my-branch',
      repository: 'acme/app',
      servers: [{ id: SERVER, domain: 'qa-1.acme.dev' }],
      afterDeploy: 'npm ci && npm run build',
      beforeDeploy: 'echo before',
      environment: { FOO: 'bar' },
      webhooks: ['https://hooks.example.com/1'],
      worker: { connection: 'redis', queue: 'default' },
      aliases: ['extra.qa-1.acme.dev'],
      isolated: false,
      php: undefined,
    });

    expect(result).toEqual({ url: 'https://my-branch.qa-1.acme.dev', id: SITE });

    const urls = requests.map((r) => `${r.method.toUpperCase()} ${r.url}`);

    // Base URL has no /v1 and every resource path is org-scoped
    expect(urls.every((u) => !u.includes('/v1'))).toBe(true);

    // Org resolved once via GET /orgs
    expect(urls.filter((u) => u === 'GET orgs')).toHaveLength(1);

    // Key v2 path shapes
    expect(urls).toContain('POST orgs/acme-inc/servers/60041/database/schemas');
    expect(urls).toContain('POST orgs/acme-inc/servers/60041/sites');
    expect(urls).toContain(`GET orgs/acme-inc/sites/${SITE}`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/sites/${SITE}/domains`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/sites/${SITE}/domains/${DOMAIN}/certificates`);
    expect(urls).toContain(`PUT orgs/acme-inc/servers/60041/sites/${SITE}/environment`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/sites/${SITE}/scheduled-jobs`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/background-processes`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/sites/${SITE}/deployments/push-to-deploy`);
    expect(urls).toContain(`POST orgs/acme-inc/servers/60041/sites/${SITE}/deployments`);
    expect(urls).toContain(`GET orgs/acme-inc/servers/60041/sites/${SITE}/deployments/${DEPLOYMENT}`);

    // Site creation carries the repo (no separate git endpoint) and a database_id
    const createSite = requests.find((r) => r.method === 'post' && /servers\/\d+\/sites$/.test(r.url))!;
    expect(createSite.data).toMatchObject({
      type: 'laravel',
      name: 'my-branch.qa-1.acme.dev',
      domain_mode: 'custom',
      web_directory: '/public',
      database_id: DB,
      source_control_provider: 'github',
      repository: 'acme/app',
      branch: 'my-branch',
      install_composer_dependencies: true,
    });
    expect(createSite.data).not.toHaveProperty('aliases');
    expect(createSite.data).not.toHaveProperty('project_type');
    expect(createSite.data).not.toHaveProperty('directory');

    // Env uses the renamed `environment` field, not `content`
    const putEnv = requests.find((r) => r.method === 'put' && /environment$/.test(r.url))!;
    expect(putEnv.data).toHaveProperty('environment');
    expect(putEnv.data).not.toHaveProperty('content');
    expect(putEnv.data.environment).toContain('FOO=bar');
    expect(putEnv.data.environment).toContain('DB_DATABASE=my_branch');

    // Certificate created against domain record with enable:true
    const cert = requests.find((r) => r.method === 'post' && /certificates$/.test(r.url))!;
    expect(cert.data).toMatchObject({ type: 'letsencrypt', enable: true });

    // Worker is a background process with a literal command
    const proc = requests.find((r) => r.method === 'post' && /background-processes$/.test(r.url))!;
    expect(proc.data).toMatchObject({
      command: 'php artisan queue:work redis --queue=default --sleep=3 --tries=3',
      user: 'forge',
      processes: 1,
    });
    expect(proc.data.name).toBeTruthy();

    // Deploy script read/write wraps content correctly
    const scriptPuts = requests.filter((r) => r.method === 'put' && /deployments\/script$/.test(r.url));
    expect(scriptPuts.length).toBe(2);
    expect(scriptPuts[0].data.content).toContain('echo before');
    expect(scriptPuts[1].data.content).toContain('npm run build');

    // No v1-only endpoints
    expect(urls.some((u) => u.includes('deployment-failure-emails'))).toBe(false);
    expect(urls.some((u) => /sites\/\d+\/git/.test(u))).toBe(false);
    expect(urls.some((u) => /sites\/\d+\/workers/.test(u))).toBe(false);
    expect(urls.some((u) => /\/env$/.test(u))).toBe(false);
  });

  test('deploy failure throws with log', async () => {
    const { Site } = await import('../../src/forge');

    const site = new Site({
      id: SITE,
      server_id: SERVER,
      name: siteAttrs.name,
      status: 'installed',
      repository_status: 'installed',
      quick_deploy: true,
      deployment_status: null,
      user: 'forge',
    } as any);

    // Force the deployment to report failure
    const forge = await import('../../src/forge');
    vi.spyOn(forge.Forge, 'deploy').mockResolvedValue({ id: DEPLOYMENT, status: 'failed-build' } as any);
    vi.spyOn(forge.Forge, 'getDeployment').mockResolvedValue({ id: DEPLOYMENT, status: 'failed-build' } as any);
    vi.spyOn(forge.Forge, 'getDeploymentLog').mockResolvedValue('npm ERR! build failed');

    await expect(site.deploy()).rejects.toThrow(/failed-build/);
  });

  test('destroyPreview deletes the site and its database via v2 paths', async () => {
    const { destroyPreview } = await import('../../src/action');
    const { Forge } = await import('../../src/forge');

    Forge.token('fake-token');
    siteExists = true;
    requests.length = 0;

    const result = await destroyPreview({
      branch: 'my-branch',
      servers: [{ id: SERVER, domain: 'qa-1.acme.dev' }],
      environment: {},
    });

    expect(result).toEqual({ id: SITE });

    const urls = requests.map((r) => `${r.method.toUpperCase()} ${r.url}`);

    expect(urls).toContain(`DELETE orgs/acme-inc/servers/${SERVER}/sites/${SITE}`);
    expect(urls).toContain(`DELETE orgs/acme-inc/servers/${SERVER}/database/schemas/${DB}`);
    expect(urls.every((u) => !u.includes('/v1'))).toBe(true);

    siteExists = false;
  });
});
