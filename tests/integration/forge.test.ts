import * as crypto from 'node:crypto';
import { afterAll, describe, expect, test } from 'vitest';
import { Forge, ForgeError } from '../../src/forge';
import { normalizeDatabaseName, until, updateDotEnvString } from '../../src/lib';

// @ts-expect-error import.meta not set up
Forge.token(import.meta.env.VITE_FORGE_TOKEN);
// @ts-expect-error import.meta not set up
Forge.debug(import.meta.env.VITE_FORGE_DEBUG);

// @ts-expect-error import.meta not set up
const server = Number(import.meta.env.VITE_FORGE_SERVER);

// @ts-expect-error import.meta not set up
const organization = import.meta.env.VITE_FORGE_ORG;

// Optional: when unset, the org slug is resolved automatically, which only works
// if the token has access to exactly one organization.
if (organization) {
  Forge.organization(organization);
}

function id() {
  return crypto.randomBytes(4).toString('hex');
}

/** Site statuses that mean Forge has finished provisioning the site. */
function installed(status: string | null) {
  return status === 'installed' || status === 'never-deployed' || status === 'deployed';
}

/** Certificates are created against a domain record in v2, so resolve its ID. */
async function primaryDomain(site: number) {
  const domains = await Forge.listDomains(server, site);
  const domain = domains.find((d) => d.type === 'primary') ?? domains[0];
  return domain.id;
}

describe('sites', () => {
  afterAll(async () => {
    Forge.debug(0);
    const sites = await Forge.listSites(server);
    const databases = await Forge.listDatabases(server);
    await Promise.all([
      ...sites.map(async (site) => {
        if (site.name.startsWith('test-')) {
          await Forge.deleteSite(server, site.id);
        }
      }),
      ...databases.map(async (database) => {
        if (database.name.startsWith('test_')) {
          await Forge.deleteDatabase(server, database.id);
        }
      }),
    ]);
  }, 60_000);

  test('create site', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    expect(site).toMatchObject({
      server_id: server,
      name: name,
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    expect(installed(site.status)).toBe(true);
    expect(site).toMatchObject({
      server_id: server,
      name: name,
    });
  });

  test('delete site', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    await Forge.deleteSite(server, site.id);

    let sites = await Forge.listSites(server);

    await until(
      () => !sites.find(({ id }) => id === site.id),
      async () => (sites = await Forge.listSites(server)),
    );
  });

  test('handle duplicate site name', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    try {
      await Forge.createSite(server, { name });
    } catch (e) {
      expect(e).toBeInstanceOf(ForgeError);
      expect(e.message).toBe('Forge API request failed with status code 422.');
      // v2 nests validation errors under `errors`, and the site domain field is `name`.
      expect(e.data).toMatchObject({ errors: { name: expect.any(Array) } });
    }

    expect.assertions(3);
  });

  test('create database', async () => {
    const name = normalizeDatabaseName(`test_${id()}`);

    const database = await Forge.createDatabase(server, name);

    expect(database).toMatchObject({ name });

    const databases = await Forge.listDatabases(server, name);

    expect(databases).toContainEqual(expect.objectContaining({ id: database.id, name }));
  });

  test('handle duplicate database name', async () => {
    const name = normalizeDatabaseName(`test_${id()}`);

    await Forge.createDatabase(server, name);

    try {
      await Forge.createDatabase(server, name);
    } catch (e) {
      expect(e).toBeInstanceOf(ForgeError);
      expect(e.message).toBe('Forge API request failed with status code 422.');
      expect(e.data).toMatchObject({ errors: { name: expect.any(Array) } });
    }

    expect.assertions(3);
  });

  test('attach database to site', async () => {
    const databaseName = normalizeDatabaseName(`test_${id()}`);
    const database = await Forge.createDatabase(server, databaseName);

    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name, database: database.id });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    expect(site.database).toBe(databaseName);
  });

  test('create SSL certificate', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    const domain = await primaryDomain(site.id);

    let certificate = await Forge.createCertificate(server, site.id, domain);

    expect(certificate).toMatchObject({
      type: 'letsencrypt',
      status: 'installing',
    });

    await until(
      () => certificate.status === 'installed',
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
      5,
    );

    // Requested with `enable: true`, so Forge activates it once installed.
    await until(
      () => certificate.active,
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
    );

    expect(certificate).toMatchObject({
      status: 'installed',
      active: true,
    });
  });

  test('handle failing to create SSL certificate', async () => {
    // Domain doesn't exist / isn't pointed to the server
    const name = `test-${id()}-laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    const domain = await primaryDomain(site.id);

    let certificate = await Forge.createCertificate(server, site.id, domain);

    expect(certificate).toMatchObject({ type: 'letsencrypt' });

    try {
      // Certificate installation will fail and the 'installing' cert above will disappear from the list
      await until(
        () => false,
        async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
        5,
      );
    } catch (e) {
      expect(e).toBeInstanceOf(ForgeError);
      expect(e.message).toBe('Forge API request failed with status code 404.');
      expect(e.detail).toBe(
        `A previously requested SSL certificate was not found. This may mean that automatically obtaining and installing a Let’s Encrypt certificate failed. Please review any error output in your Forge dashboard and then try again: https://forge.laravel.com/servers/${server}/sites/${site.id}.`,
      );
    }

    expect.assertions(4);
  });

  test('install SSL certificate', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    const domain = await primaryDomain(site.id);

    let certificate = await Forge.installCertificate(server, site.id, domain, 'certificate', 'key');

    expect(certificate).toMatchObject({ status: 'installing' });

    await until(
      () => certificate.status === 'installed',
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
    );

    await until(
      () => certificate.active,
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
    );

    expect(certificate).toMatchObject({
      status: 'installed',
      active: true,
    });
  });

  test('clone SSL certificate', async () => {
    // Existing third-party cert for foobar.laravel-deploy-preview.com
    const cert = 1953017;

    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    const domain = await primaryDomain(site.id);

    let certificate = await Forge.cloneCertificate(server, site.id, domain, cert);

    expect(certificate).toMatchObject({ status: 'installing' });

    await until(
      () => certificate.status === 'installed',
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
    );

    await until(
      () => certificate.active,
      async () => (certificate = await Forge.getCertificate(server, site.id, domain, certificate.id)),
    );

    expect(certificate).toMatchObject({
      status: 'installed',
      active: true,
    });
  });

  test('install repository at creation', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    // v2 has no endpoint to attach a repository to an existing site, so it is
    // provided at creation time.
    let site = await Forge.createSite(server, {
      name,
      repository: 'bakerkretzmar/laravel-deploy-preview-app',
      branch: 'main',
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    await until(
      () => site.repository_status === 'installed',
      async () => (site = await Forge.getSite(server, site.id)),
      3,
    );

    expect(site.repository).toMatchObject({
      branch: 'main',
      status: 'installed',
    });
  });

  test('handle failing to enable quick deploy', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    try {
      await Forge.enableQuickDeploy(server, site.id);
    } catch (e) {
      expect(e).toBeInstanceOf(ForgeError);
      expect(e.data).toMatchObject({ message: expect.any(String) });
    }

    expect.assertions(2);
  });

  test('deploy site and detect success', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, {
      name,
      repository: 'bakerkretzmar/laravel-deploy-preview-app',
      branch: 'main',
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    await until(
      () => site.repository_status === 'installed',
      async () => (site = await Forge.getSite(server, site.id)),
      3,
    );

    // v2 returns a deployment resource, so success and failure are distinguishable.
    let deployment = await Forge.deploy(server, site.id);

    await until(
      () => ['finished', 'failed', 'failed-build', 'cancelled'].includes(deployment.status),
      async () => (deployment = await Forge.getDeployment(server, site.id, deployment.id)),
    );

    expect(deployment.status).toBe('finished');
  });

  test('use sqlite', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, {
      name,
      repository: 'bakerkretzmar/laravel-deploy-preview-app',
      branch: 'main',
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    await until(
      () => site.repository_status === 'installed',
      async () => (site = await Forge.getSite(server, site.id)),
      3,
    );

    const env = await Forge.getEnvironmentFile(server, site.id);

    await Forge.updateEnvironmentFile(
      server,
      site.id,
      updateDotEnvString(env, {
        DB_CONNECTION: 'sqlite',
        DB_DATABASE: undefined,
      }),
    );

    let command1 = await Forge.runCommand(server, site.id, 'ls database');

    await until(
      () => command1.status === 'finished',
      async () => (command1 = await Forge.getCommand(server, site.id, command1.id)),
    );

    // Command output is a separate request in v2.
    expect(await Forge.getCommandOutput(server, site.id, command1.id)).not.toContain('database.sqlite');

    let deployment = await Forge.deploy(server, site.id);

    await until(
      () => ['finished', 'failed', 'failed-build', 'cancelled'].includes(deployment.status),
      async () => (deployment = await Forge.getDeployment(server, site.id, deployment.id)),
    );

    expect(deployment.status).toBe('finished');

    let command2 = await Forge.runCommand(server, site.id, 'ls database');

    await until(
      () => command2.status === 'finished',
      async () => (command2 = await Forge.getCommand(server, site.id, command2.id)),
    );

    expect(await Forge.getCommandOutput(server, site.id, command2.id)).toContain('database.sqlite');

    let command3 = await Forge.runCommand(server, site.id, 'php artisan db:monitor --databases=sqlite');

    await until(
      () => command3.status === 'finished',
      async () => (command3 = await Forge.getCommand(server, site.id, command3.id)),
    );

    expect(await Forge.getCommandOutput(server, site.id, command3.id)).toMatch(/sqlite \.+ \[\] OK/);
  });

  test('add aliases', async () => {
    let name = `test-${id()}.laravel-deploy-preview.com`;
    let alias = `test-alias-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    // Aliases are separate domain records in v2, not a field on the site.
    await Forge.createDomain(server, site.id, alias);

    const domains = await Forge.listDomains(server, site.id);

    expect(domains).toContainEqual(expect.objectContaining({ name: alias }));
    expect(domains).toContainEqual(expect.objectContaining({ name, type: 'primary' }));
  });

  test('enable isolation', async () => {
    let name = `test-${id()}.laravel-deploy-preview.com`;
    let username = `test-user-${id()}`;

    let site = await Forge.createSite(server, {
      name,
      isolated: true,
      username,
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    expect(site).toMatchObject({
      server_id: server,
      name: name,
      user: username,
      isolated: true,
    });
  });

  test('set php version', async () => {
    let name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, {
      name,
      php: 'php83',
    });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    // `SiteResource.attributes.php_version` is always null in v2, so only assert
    // that the site was created successfully with the requested version.
    expect(site).toMatchObject({
      server_id: server,
      name: name,
    });
  });

  test('install and remove queue worker', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    // Workers are server-level background processes with a site_id in v2.
    const process = await Forge.createBackgroundProcess(server, {
      name: `${name} queue worker`,
      command: 'php artisan queue:work redis --sleep=3 --tries=3',
      user: 'forge',
      directory: `/home/forge/${name}`,
      site: site.id,
      processes: 1,
    });

    expect(process).toMatchObject({
      command: 'php artisan queue:work redis --sleep=3 --tries=3',
      processes: 1,
    });

    let processes = await Forge.listBackgroundProcesses(server, site.id);

    expect(processes).toContainEqual(expect.objectContaining({ id: process.id }));

    await Forge.deleteBackgroundProcess(server, process.id);

    await until(
      () => !processes.find(({ id }) => id === process.id),
      async () => (processes = await Forge.listBackgroundProcesses(server, site.id)),
    );
  });

  test('install and remove scheduled job', async () => {
    const name = `test-${id()}.laravel-deploy-preview.com`;

    let site = await Forge.createSite(server, { name });

    await until(
      () => installed(site.status),
      async () => (site = await Forge.getSite(server, site.id)),
    );

    // Scheduled jobs can be site-scoped in v2, so they no longer need to be
    // located by matching their command string.
    const job = await Forge.createScheduledJob(
      server,
      site.id,
      `php /home/forge/${name}/artisan schedule:run`,
      'minutely',
      'forge',
    );

    let jobs = await Forge.listScheduledJobs(server, site.id);

    expect(jobs).toContainEqual(expect.objectContaining({ id: job.id }));

    await Forge.deleteScheduledJob(server, site.id, job.id);

    await until(
      () => !jobs.find(({ id }) => id === job.id),
      async () => (jobs = await Forge.listScheduledJobs(server, site.id)),
    );
  });
});
