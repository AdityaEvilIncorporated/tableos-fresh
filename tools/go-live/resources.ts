import { randomBytes } from 'node:crypto';
import { COSTS, type CostKey } from './costs.ts';

/** Everything the deployment is made of. Names are fixed so update and teardown can find them. */
export interface Config {
  project: string;
  billingAccount?: string;
  region: string;
  adminEmail?: string;
  tag: string;
}

export const NAMES = {
  repo: 'tableos',
  sql: 'tableos-db',
  database: 'app',
  dbUser: 'tableos',
  serviceAccount: 'tableos-run',
  job: 'tableos-migrate',
  service: 'tableos',
  secrets: { dbUrl: 'tableos-database-url', appDbUrl: 'tableos-app-database-url', auth: 'tableos-auth-secret' },
} as const;

export const APIS = [
  'run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com',
  'artifactregistry.googleapis.com', 'cloudbuild.googleapis.com', 'iam.googleapis.com',
];

/** Least privilege for the runtime service account: reach Cloud SQL and read its own secrets. */
export const SA_ROLES = ['roles/cloudsql.client', 'roles/secretmanager.secretAccessor'];

export const image = (c: Config) => `${c.region}-docker.pkg.dev/${c.project}/${NAMES.repo}/tableos:${c.tag}`;
export const saEmail = (c: Config) => `${NAMES.serviceAccount}@${c.project}.iam.gserviceaccount.com`;
export const sqlConnection = (c: Config) => `${c.project}:${c.region}:${NAMES.sql}`;

const pw = () => randomBytes(24).toString('hex');
/** Cloud Run reaches Cloud SQL over the unix socket mounted at /cloudsql. */
export const dbUrl = (c: Config, user: string, password: string) =>
  `postgres://${user}:${password}@localhost/${NAMES.database}?host=/cloudsql/${sqlConnection(c)}`;

/** A gcloud call; `input` goes to stdin (used for secret values, never printed). */
export interface Cmd {
  args: string[];
  input?: string;
  /** Argument values to hide when the command is printed. */
  secret?: string[];
}

export interface Step {
  key: string;
  /** What gets created, for the plan. */
  title: string;
  cost: CostKey;
  /** Read-only check: exit 0 with output (matching existsMatch, if set) means it exists, so create is skipped. */
  exists?: string[];
  existsMatch?: string;
  create: (c: Config) => Cmd[];
}

const g = (...args: string[]): Cmd => ({ args });

export function createSteps(c: Config): Step[] {
  const P = ['--project', c.project];
  const R = ['--region', c.region];
  const secretsFlags = `DATABASE_URL=${NAMES.secrets.dbUrl}:latest,APP_DATABASE_URL=${NAMES.secrets.appDbUrl}:latest,BETTER_AUTH_SECRET=${NAMES.secrets.auth}:latest`;
  const secretStep = (key: string, name: string, title: string, value: () => { pre?: Cmd[]; data: string }): Step => ({
    key,
    title,
    cost: 'secret',
    exists: ['secrets', 'describe', name, ...P],
    create: () => {
      const v = value();
      return [...(v.pre ?? []), { args: ['secrets', 'create', name, '--replication-policy=automatic', '--data-file=-', ...P], input: v.data }];
    },
  });

  return [
    {
      key: 'billing',
      title: `Link project ${c.project} to billing account ${c.billingAccount ?? '(already linked)'}`,
      cost: 'free',
      exists: ['billing', 'projects', 'describe', c.project, '--format=value(billingAccountName)'],
      existsMatch: c.billingAccount ? `billingAccounts/${c.billingAccount}` : undefined,
      // The Cloud Billing API must be on before the project can be linked.
      create: () => [g('services', 'enable', 'cloudbilling.googleapis.com', ...P), g('billing', 'projects', 'link', c.project, `--billing-account=${c.billingAccount}`)],
    },
    {
      key: 'apis',
      title: `Enable APIs: ${APIS.join(', ')}`,
      cost: 'free',
      exists: ['services', 'list', '--enabled', `--filter=config.name=${APIS[0]}`, '--format=value(config.name)', ...P],
      create: () => [g('services', 'enable', ...APIS, ...P)],
    },
    {
      key: 'repo',
      title: `Artifact Registry repository ${NAMES.repo} (Docker, ${c.region})`,
      cost: 'artifactRegistry',
      exists: ['artifacts', 'repositories', 'describe', NAMES.repo, `--location=${c.region}`, ...P],
      create: () => [g('artifacts', 'repositories', 'create', NAMES.repo, '--repository-format=docker', `--location=${c.region}`, ...P)],
    },
    {
      key: 'image',
      title: `Container image ${image(c)} (built by Cloud Build)`,
      cost: 'cloudBuild',
      create: () => [g('builds', 'submit', `--tag=${image(c)}`, ...P, '.')],
    },
    {
      key: 'sql',
      title: `Cloud SQL PostgreSQL 16 instance ${NAMES.sql} (db-g1-small, 10 GB SSD, ${c.region})`,
      cost: 'cloudSql',
      exists: ['sql', 'instances', 'describe', NAMES.sql, ...P],
      create: () => [
        g('sql', 'instances', 'create', NAMES.sql, '--database-version=POSTGRES_16', '--edition=ENTERPRISE', '--tier=db-g1-small',
          '--storage-type=SSD', '--storage-size=10', '--storage-auto-increase', '--backup-start-time=21:30', ...R, ...P),
      ],
    },
    {
      key: 'database',
      title: `Cloud SQL database ${NAMES.database}`,
      cost: 'free',
      exists: ['sql', 'databases', 'describe', NAMES.database, `--instance=${NAMES.sql}`, ...P],
      create: () => [g('sql', 'databases', 'create', NAMES.database, `--instance=${NAMES.sql}`, ...P)],
    },
    secretStep('secret-db', NAMES.secrets.dbUrl, `Cloud SQL user ${NAMES.dbUser} and Secret Manager secret ${NAMES.secrets.dbUrl}`, () => {
      const p = pw();
      return { pre: [{ args: ['sql', 'users', 'create', NAMES.dbUser, `--instance=${NAMES.sql}`, `--password=${p}`, ...P], secret: [p] }], data: dbUrl(c, NAMES.dbUser, p) };
    }),
    secretStep('secret-app-db', NAMES.secrets.appDbUrl, `Secret Manager secret ${NAMES.secrets.appDbUrl} (app role tableos_app)`, () => ({
      data: dbUrl(c, 'tableos_app', pw()),
    })),
    secretStep('secret-auth', NAMES.secrets.auth, `Secret Manager secret ${NAMES.secrets.auth}`, () => ({ data: randomBytes(32).toString('hex') })),
    {
      key: 'service-account',
      title: `Runtime service account ${saEmail(c)} with roles ${SA_ROLES.join(', ')}`,
      cost: 'free',
      exists: ['iam', 'service-accounts', 'describe', saEmail(c), ...P],
      create: () => [
        g('iam', 'service-accounts', 'create', NAMES.serviceAccount, '--display-name=TableOS Cloud Run', ...P),
        ...SA_ROLES.map((role) => g('projects', 'add-iam-policy-binding', c.project, `--member=serviceAccount:${saEmail(c)}`, `--role=${role}`, '--condition=None')),
      ],
    },
    {
      key: 'job',
      title: `Cloud Run job ${NAMES.job} (database migrations and first admin)`,
      cost: 'migrationJob',
      create: () => [
        g('run', 'jobs', 'deploy', NAMES.job, `--image=${image(c)}`, ...R, ...P, `--service-account=${saEmail(c)}`,
          `--set-cloudsql-instances=${sqlConnection(c)}`, `--set-secrets=${secretsFlags}`, '--set-env-vars=NODE_ENV=production',
          '--command=node', '--args=dist/db/deploy-setup.js', '--max-retries=0', '--task-timeout=600s'),
      ],
    },
    {
      key: 'service',
      title: `Cloud Run service ${NAMES.service} (public, ${c.region}, scales to zero)`,
      cost: 'cloudRun',
      create: () => [
        g('run', 'deploy', NAMES.service, `--image=${image(c)}`, ...R, ...P, `--service-account=${saEmail(c)}`,
          // update-* (not set-*) so settings the owner added by hand, like SMTP_URL and MAIL_FROM, survive every update.
          `--add-cloudsql-instances=${sqlConnection(c)}`, `--update-secrets=${secretsFlags}`, '--update-env-vars=NODE_ENV=production',
          '--allow-unauthenticated', '--port=8080', '--min-instances=0', '--max-instances=4', '--memory=512Mi'),
      ],
    },
  ];
}

/** Commands that run after the job exists: migrations (and the first admin) before the service is deployed. */
export function migrateCmd(c: Config, admin?: { email: string; token: string }): Cmd {
  const env = admin ? [`--update-env-vars=ADMIN_EMAIL=${admin.email},ADMIN_SETUP_TOKEN=${admin.token}`] : [];
  return g('run', 'jobs', 'execute', NAMES.job, ...['--region', c.region], ...['--project', c.project], '--wait', ...env);
}

export const urlCmd = (c: Config): Cmd => g('run', 'services', 'describe', NAMES.service, '--region', c.region, '--project', c.project, '--format=value(status.url)');

export const setUrlCmd = (c: Config, url: string): Cmd =>
  g('run', 'services', 'update', NAMES.service, '--region', c.region, '--project', c.project, `--update-env-vars=BETTER_AUTH_URL=${url},PUBLIC_BASE_URL=${url}`);

/** What teardown removes, in order. The project itself is never deleted. */
export function teardownSteps(c: Config): { title: string; exists: string[]; del: string[] }[] {
  const P = ['--project', c.project];
  const R = ['--region', c.region];
  return [
    { title: `Cloud Run service ${NAMES.service}`, exists: ['run', 'services', 'describe', NAMES.service, ...R, ...P], del: ['run', 'services', 'delete', NAMES.service, ...R, ...P, '--quiet'] },
    { title: `Cloud Run job ${NAMES.job}`, exists: ['run', 'jobs', 'describe', NAMES.job, ...R, ...P], del: ['run', 'jobs', 'delete', NAMES.job, ...R, ...P, '--quiet'] },
    { title: `Cloud SQL instance ${NAMES.sql} (all restaurant data)`, exists: ['sql', 'instances', 'describe', NAMES.sql, ...P], del: ['sql', 'instances', 'delete', NAMES.sql, ...P, '--quiet'] },
    ...Object.values(NAMES.secrets).map((s) => ({ title: `Secret ${s}`, exists: ['secrets', 'describe', s, ...P], del: ['secrets', 'delete', s, ...P, '--quiet'] })),
    { title: `Artifact Registry repository ${NAMES.repo}`, exists: ['artifacts', 'repositories', 'describe', NAMES.repo, `--location=${c.region}`, ...P], del: ['artifacts', 'repositories', 'delete', NAMES.repo, `--location=${c.region}`, ...P, '--quiet'] },
  ];
}

export const COST_OF = (s: Step) => COSTS[s.cost];
