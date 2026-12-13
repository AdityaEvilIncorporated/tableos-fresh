import { randomBytes } from 'node:crypto';
import { COSTS, type CostKey } from './costs.ts';

/** Everything the deployment is made of. Names are fixed so update and teardown can find them. */
export interface Config {
  project: string;
  billingAccount?: string;
  region: string;
  adminEmail?: string;
  tag: string;
  /** Cloud SQL instance in use (default tableos-db); set after switching to a restored instance. */
  sqlInstance?: string;
  /** Second region for the off-site export bucket (default: asia-south2 for asia-south1, else asia). */
  backupRegion?: string;
  /** Where Cloud Monitoring alerts go (email channel). Without it no alert policies are made. */
  alertEmail?: string;
}

export const NAMES = {
  repo: 'tableos',
  sql: 'tableos-db',
  database: 'app',
  dbUser: 'tableos',
  serviceAccount: 'tableos-run',
  job: 'tableos-migrate',
  service: 'tableos',
  backupJob: 'tableos-backup',
  backupSchedule: 'tableos-nightly-backup',
  backupServiceAccount: 'tableos-backup',
  secrets: { dbUrl: 'tableos-database-url', appDbUrl: 'tableos-app-database-url', auth: 'tableos-auth-secret', featureKey: 'tableos-feature-signing-key' },
} as const;

export const APIS = [
  'run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com',
  'artifactregistry.googleapis.com', 'cloudbuild.googleapis.com', 'iam.googleapis.com',
  'cloudscheduler.googleapis.com', 'storage.googleapis.com', 'monitoring.googleapis.com',
];

/** Backup settings (docs/database-plan.md section 6). */
export const BACKUP = {
  startTime: '21:30', // UTC = 03:00 IST, after closing
  retainedBackups: 30,
  logDays: 7,
  /** Nightly export, verify and alert job (UTC). */
  schedule: '30 22 * * *',
  dailyDays: 35,
  monthlyDays: 400,
  finalBackupDays: 365,
} as const;

/** The backup job can export, import into scratch databases and clone for drills; it never serves traffic. */
export const BACKUP_SA_ROLES = ['roles/cloudsql.admin', 'roles/cloudsql.client', 'roles/secretmanager.secretAccessor', 'roles/run.invoker'];

export const bucketName = (c: Config) => `${c.project}-tableos-backups`;
export const backupRegion = (c: Config) => c.backupRegion ?? (c.region === 'asia-south1' ? 'asia-south2' : 'asia');
export const backupSaEmail = (c: Config) => `${NAMES.backupServiceAccount}@${c.project}.iam.gserviceaccount.com`;

/** Object lifecycle: daily exports kept 35 days, first-of-month exports 13 months, teardown exports kept. */
export const LIFECYCLE = JSON.stringify({
  rule: [
    { action: { type: 'Delete' }, condition: { age: BACKUP.dailyDays + 1, matchesPrefix: ['daily/'] } },
    { action: { type: 'Delete' }, condition: { age: BACKUP.monthlyDays, matchesPrefix: ['monthly/'] } },
    { action: { type: 'Delete' }, condition: { daysSinceNoncurrentTime: 7 } },
  ],
});

export const sqlBackupFlags = [
  `--backup-start-time=${BACKUP.startTime}`, `--retained-backups-count=${BACKUP.retainedBackups}`,
  '--enable-point-in-time-recovery', `--retained-transaction-log-days=${BACKUP.logDays}`,
];

/** Least privilege for the runtime service account: reach Cloud SQL and read its own secrets. */
export const SA_ROLES = ['roles/cloudsql.client', 'roles/secretmanager.secretAccessor'];

export const image = (c: Config) => `${c.region}-docker.pkg.dev/${c.project}/${NAMES.repo}/tableos:${c.tag}`;
export const saEmail = (c: Config) => `${NAMES.serviceAccount}@${c.project}.iam.gserviceaccount.com`;
export const sqlName = (c: Config) => c.sqlInstance ?? NAMES.sql;
export const sqlConnection = (c: Config) => `${c.project}:${c.region}:${sqlName(c)}`;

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
  /**
   * Commands that need a value read from the project first (e.g. the Cloud SQL service agent). Runs after create,
   * and also when the resource already exists. `read` runs a read-only gcloud command and returns its output.
   */
  after?: (c: Config, read: (args: string[]) => string) => Cmd[];
  /** Read-only check: exit 0 with output (matching existsMatch, if set) means it exists, so create is skipped. */
  exists?: string[];
  existsMatch?: string;
  create: (c: Config) => Cmd[];
}

const g = (...args: string[]): Cmd => ({ args });

export function createSteps(c: Config): Step[] {
  const P = ['--project', c.project];
  const R = ['--region', c.region];
  const secretsFlags = `DATABASE_URL=${NAMES.secrets.dbUrl}:latest,APP_DATABASE_URL=${NAMES.secrets.appDbUrl}:latest,BETTER_AUTH_SECRET=${NAMES.secrets.auth}:latest,FEATURE_SIGNING_KEY=${NAMES.secrets.featureKey}:latest`;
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
      title: `Cloud SQL PostgreSQL 16 instance ${sqlName(c)} (db-g1-small, 10 GB SSD, ${c.region})`,
      cost: 'cloudSql',
      exists: ['sql', 'instances', 'describe', sqlName(c), ...P],
      create: () => [
        g('sql', 'instances', 'create', sqlName(c), '--database-version=POSTGRES_16', '--edition=ENTERPRISE', '--tier=db-g1-small',
          '--storage-type=SSD', '--storage-size=10', '--storage-auto-increase', ...sqlBackupFlags, ...R, ...P),
      ],
    },
    {
      key: 'sql-backups',
      title: `Backups on ${sqlName(c)}: daily at 03:00 IST, ${BACKUP.retainedBackups} kept, point-in-time recovery for ${BACKUP.logDays} days`,
      cost: 'pitr',
      // No exists check: patching is idempotent, so apply and update always bring an older instance up to these settings.
      create: () => [g('sql', 'instances', 'patch', sqlName(c), ...sqlBackupFlags, '--quiet', ...P)],
    },
    {
      key: 'backup-bucket',
      title: `Off-site export bucket gs://${bucketName(c)} (${backupRegion(c)}, private, versioned, ${BACKUP.dailyDays}-day retention)`,
      cost: 'backupBucket',
      exists: ['storage', 'buckets', 'describe', `gs://${bucketName(c)}`, ...P],
      create: () => [
        { args: ['storage', 'buckets', 'create', `gs://${bucketName(c)}`, `--location=${backupRegion(c)}`, '--uniform-bucket-level-access',
          '--public-access-prevention', `--retention-period=${BACKUP.dailyDays}d`, '--lifecycle-file=/dev/stdin', ...P], input: LIFECYCLE },
        g('storage', 'buckets', 'update', `gs://${bucketName(c)}`, '--versioning', ...P),
      ],
      // Cloud SQL writes exports with its own service agent, which needs write access to the bucket.
      after: (cfg, read) => {
        const agent = read(['sql', 'instances', 'describe', sqlName(c), '--format=value(serviceAccountEmailAddress)', ...P]) || '<cloud-sql-service-agent>';
        return [
          g('storage', 'buckets', 'add-iam-policy-binding', `gs://${bucketName(cfg)}`, `--member=serviceAccount:${agent}`, '--role=roles/storage.objectAdmin', ...P),
          g('storage', 'buckets', 'add-iam-policy-binding', `gs://${bucketName(cfg)}`, `--member=serviceAccount:${backupSaEmail(cfg)}`, '--role=roles/storage.objectViewer', ...P),
        ];
      },
    },
    {
      key: 'database',
      title: `Cloud SQL database ${NAMES.database}`,
      cost: 'free',
      exists: ['sql', 'databases', 'describe', NAMES.database, `--instance=${sqlName(c)}`, ...P],
      create: () => [g('sql', 'databases', 'create', NAMES.database, `--instance=${sqlName(c)}`, ...P)],
    },
    secretStep('secret-db', NAMES.secrets.dbUrl, `Cloud SQL user ${NAMES.dbUser} and Secret Manager secret ${NAMES.secrets.dbUrl}`, () => {
      const p = pw();
      return { pre: [{ args: ['sql', 'users', 'create', NAMES.dbUser, `--instance=${sqlName(c)}`, `--password=${p}`, ...P], secret: [p] }], data: dbUrl(c, NAMES.dbUser, p) };
    }),
    secretStep('secret-app-db', NAMES.secrets.appDbUrl, `Secret Manager secret ${NAMES.secrets.appDbUrl} (app role tableos_app)`, () => ({
      data: dbUrl(c, 'tableos_app', pw()),
    })),
    secretStep('secret-auth', NAMES.secrets.auth, `Secret Manager secret ${NAMES.secrets.auth}`, () => ({ data: randomBytes(32).toString('hex') })),
    // Signs the Windows app's feature snapshot. Changing it later makes every PC fetch a new snapshot at its next sync.
    secretStep('secret-feature-key', NAMES.secrets.featureKey, `Secret Manager secret ${NAMES.secrets.featureKey}`, () => ({ data: randomBytes(32).toString('hex') })),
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
      key: 'backup-service-account',
      title: `Backup service account ${backupSaEmail(c)} with roles ${BACKUP_SA_ROLES.join(', ')}`,
      cost: 'free',
      exists: ['iam', 'service-accounts', 'describe', backupSaEmail(c), ...P],
      create: () => [
        g('iam', 'service-accounts', 'create', NAMES.backupServiceAccount, '--display-name=TableOS backups', ...P),
        ...BACKUP_SA_ROLES.map((role) => g('projects', 'add-iam-policy-binding', c.project, `--member=serviceAccount:${backupSaEmail(c)}`, `--role=${role}`, '--condition=None')),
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
      key: 'backup-job',
      title: `Cloud Run job ${NAMES.backupJob} (nightly export to gs://${bucketName(c)}, restore check, alerts)`,
      cost: 'backupJob',
      create: () => [
        g('run', 'jobs', 'deploy', NAMES.backupJob, `--image=${image(c)}`, ...R, ...P, `--service-account=${backupSaEmail(c)}`,
          `--set-cloudsql-instances=${sqlConnection(c)}`, `--set-secrets=DATABASE_URL=${NAMES.secrets.dbUrl}:latest`,
          `--update-env-vars=NODE_ENV=production,BACKUP_BACKEND=cloudsql,BACKUP_BUCKET=${bucketName(c)},GCP_PROJECT=${c.project},CLOUDSQL_INSTANCE=${sqlName(c)}`,
          '--command=node', '--args=dist/ops/db-jobs.js,nightly', '--max-retries=1', '--task-timeout=10800s'),
      ],
    },
    {
      key: 'backup-schedule',
      title: `Cloud Scheduler job ${NAMES.backupSchedule} (runs ${NAMES.backupJob} daily at 04:00 IST)`,
      cost: 'free',
      exists: ['scheduler', 'jobs', 'describe', NAMES.backupSchedule, `--location=${c.region}`, ...P],
      create: () => [
        g('scheduler', 'jobs', 'create', 'http', NAMES.backupSchedule, `--location=${c.region}`, `--schedule=${BACKUP.schedule}`, '--time-zone=Etc/UTC',
          `--uri=https://run.googleapis.com/v2/projects/${c.project}/locations/${c.region}/jobs/${NAMES.backupJob}:run`, '--http-method=POST',
          `--oauth-service-account-email=${backupSaEmail(c)}`, ...P),
      ],
    },
    ...alertSteps(c),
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

/** Before teardown deletes the instance: a full export to the off-site bucket, which is never deleted. */
export const finalExportCmd = (c: Config, stamp: string): Cmd =>
  g('sql', 'export', 'sql', sqlName(c), `gs://${bucketName(c)}/final/${NAMES.database}-${stamp}.sql.gz`, `--database=${NAMES.database}`, '--project', c.project);

/** What teardown removes, in order. The project and the backup bucket are never deleted. */
export function teardownSteps(c: Config): { title: string; exists: string[]; del: string[] }[] {
  const P = ['--project', c.project];
  const R = ['--region', c.region];
  return [
    { title: `Cloud Run service ${NAMES.service}`, exists: ['run', 'services', 'describe', NAMES.service, ...R, ...P], del: ['run', 'services', 'delete', NAMES.service, ...R, ...P, '--quiet'] },
    { title: `Cloud Run job ${NAMES.job}`, exists: ['run', 'jobs', 'describe', NAMES.job, ...R, ...P], del: ['run', 'jobs', 'delete', NAMES.job, ...R, ...P, '--quiet'] },
    { title: `Cloud Scheduler job ${NAMES.backupSchedule}`, exists: ['scheduler', 'jobs', 'describe', NAMES.backupSchedule, `--location=${c.region}`, ...P], del: ['scheduler', 'jobs', 'delete', NAMES.backupSchedule, `--location=${c.region}`, ...P, '--quiet'] },
    { title: `Cloud Run job ${NAMES.backupJob}`, exists: ['run', 'jobs', 'describe', NAMES.backupJob, ...R, ...P], del: ['run', 'jobs', 'delete', NAMES.backupJob, ...R, ...P, '--quiet'] },
    {
      title: `Cloud SQL instance ${sqlName(c)} (all restaurant data; a final backup is kept ${BACKUP.finalBackupDays} days)`,
      exists: ['sql', 'instances', 'describe', sqlName(c), ...P],
      del: ['sql', 'instances', 'delete', sqlName(c), '--enable-final-backup', `--final-backup-retention-days=${BACKUP.finalBackupDays}`,
        '--final-backup-description=go-live teardown', ...P, '--quiet'],
    },
    ...Object.values(NAMES.secrets).map((s) => ({ title: `Secret ${s}`, exists: ['secrets', 'describe', s, ...P], del: ['secrets', 'delete', s, ...P, '--quiet'] })),
    { title: `Artifact Registry repository ${NAMES.repo}`, exists: ['artifacts', 'repositories', 'describe', NAMES.repo, `--location=${c.region}`, ...P], del: ['artifacts', 'repositories', 'delete', NAMES.repo, `--location=${c.region}`, ...P, '--quiet'] },
  ];
}

export const COST_OF = (s: Step) => COSTS[s.cost];


// ---------- alerts (C5, docs/database-plan.md section 11) ----------
export const ALERT_CHANNEL = 'TableOS alerts';

/** Cloud Monitoring alert policies: name, metric filter, threshold, duration. All go to the one email channel. */
export function alertPolicies(c: Config) {
  const db = `resource.type = "cloudsql_database" AND resource.labels.database_id = "${c.project}:${sqlName(c)}"`;
  const run = `resource.type = "cloud_run_revision" AND resource.labels.service_name = "${NAMES.service}"`;
  const job = `resource.type = "cloud_run_job" AND resource.labels.job_name = "${NAMES.backupJob}"`;
  const p = (name: string, filter: string, threshold: number, seconds: number, aligner = 'ALIGN_MEAN') => ({
    displayName: `TableOS: ${name}`,
    combiner: 'OR',
    conditions: [{
      displayName: name,
      conditionThreshold: {
        filter, comparison: 'COMPARISON_GT', thresholdValue: threshold, duration: `${seconds}s`,
        aggregations: [{ alignmentPeriod: '300s', perSeriesAligner: aligner }],
      },
    }],
  });
  return [
    p('database CPU over 80 %', `${db} AND metric.type = "cloudsql.googleapis.com/database/cpu/utilization"`, 0.8, 900),
    // db-g1-small allows 50 connections; 40 is 80 %.
    p('database connections over 80 %', `${db} AND metric.type = "cloudsql.googleapis.com/database/postgresql/num_backends"`, 40, 300),
    p('database storage over 80 %', `${db} AND metric.type = "cloudsql.googleapis.com/database/disk/utilization"`, 0.8, 300),
    p('server errors (5xx)', `${run} AND metric.type = "run.googleapis.com/request_count" AND metric.labels.response_code_class = "5xx"`, 10, 300, 'ALIGN_SUM'),
    p('nightly backup job failed', `${job} AND metric.type = "run.googleapis.com/job/completed_execution_count" AND metric.labels.result = "failed"`, 0, 0, 'ALIGN_SUM'),
  ];
}

function alertSteps(c: Config): Step[] {
  if (!c.alertEmail) return [];
  const P = ['--project', c.project];
  return [
    {
      key: 'alert-channel',
      title: `Cloud Monitoring email channel "${ALERT_CHANNEL}" (${c.alertEmail})`,
      cost: 'free',
      exists: ['beta', 'monitoring', 'channels', 'list', `--filter=displayName="${ALERT_CHANNEL}"`, '--format=value(name)', ...P],
      existsMatch: 'projects/',
      create: () => [
        g('beta', 'monitoring', 'channels', 'create', `--display-name=${ALERT_CHANNEL}`, '--type=email', `--channel-labels=email_address=${c.alertEmail}`, ...P),
      ],
    },
    {
      key: 'alert-policies',
      title: `Cloud Monitoring alert policies (${alertPolicies(c).map((x) => x.displayName.replace('TableOS: ', '')).join(', ')})`,
      cost: 'free',
      create: () => [],
      // The channel's id is only known once it exists; policies already there are left alone.
      after: (cfg, read) => {
        const channel = read(['beta', 'monitoring', 'channels', 'list', `--filter=displayName="${ALERT_CHANNEL}"`, '--format=value(name)', ...P]).split('\n')[0]?.trim() || '<channel>';
        const have = read(['alpha', 'monitoring', 'policies', 'list', '--format=value(displayName)', ...P]);
        return alertPolicies(cfg)
          .filter((x) => !have.split('\n').map((l) => l.trim()).includes(x.displayName))
          .map((x) => g('alpha', 'monitoring', 'policies', 'create', `--policy=${JSON.stringify({ ...x, notificationChannels: [channel] })}`, ...P));
      },
    },
  ];
}

// ---------- password rotation (C5, every 90 days) ----------
/**
 * New passwords for the owner user and tableos_app. New secret versions are added first (nothing reads them until
 * a restart), then the owner password changes, the migration job sets the app role's password from the new
 * secret, and the service and jobs pick up :latest on a new revision. Billing PCs keep working offline meanwhile.
 */
export function rotateDbPasswordCmds(c: Config): Cmd[] {
  const P = ['--project', c.project];
  const R = ['--region', c.region];
  const owner = pw();
  const app = pw();
  return [
    { args: ['secrets', 'versions', 'add', NAMES.secrets.dbUrl, '--data-file=-', ...P], input: dbUrl(c, NAMES.dbUser, owner) },
    { args: ['secrets', 'versions', 'add', NAMES.secrets.appDbUrl, '--data-file=-', ...P], input: dbUrl(c, 'tableos_app', app) },
    { args: ['sql', 'users', 'set-password', NAMES.dbUser, `--instance=${sqlName(c)}`, `--password=${owner}`, ...P], secret: [owner] },
    g('run', 'jobs', 'execute', NAMES.job, ...R, ...P, '--wait'),
    g('run', 'services', 'update', NAMES.service, ...R, ...P, `--update-secrets=DATABASE_URL=${NAMES.secrets.dbUrl}:latest,APP_DATABASE_URL=${NAMES.secrets.appDbUrl}:latest`),
  ];
}
