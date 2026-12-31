-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "ownerId" UUID,
ADD COLUMN     "suspendedAt" TIMESTAMPTZ(3),
ADD COLUMN     "suspendedReason" TEXT;

-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "createdById" UUID;

-- AlterTable
ALTER TABLE "Repository" ADD COLUMN     "webhookEnabled" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "RepositoryConnection" ADD COLUMN     "githubAccountId" UUID;

-- AlterTable
ALTER TABLE "Service" ADD COLUMN     "autoRollback" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "createdById" UUID;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "adminPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "isSuperAdmin" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lastLoginAt" TIMESTAMPTZ(3),
ADD COLUMN     "suspendedAt" TIMESTAMPTZ(3),
ADD COLUMN     "suspendedReason" TEXT;

-- CreateTable
CREATE TABLE "GithubAccount" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "githubId" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "tokenExpiresAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "GithubAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationPreference" (
    "userId" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "inApp" BOOLEAN NOT NULL,
    "email" BOOLEAN NOT NULL,

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("userId","event")
);

-- CreateTable
CREATE TABLE "Plan" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "limits" JSONB NOT NULL,
    "priceCents" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResourceQuota" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "organizationId" UUID,
    "limits" JSONB NOT NULL,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ResourceQuota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "GithubAccount_userId_githubId_key" ON "GithubAccount"("userId", "githubId");

-- CreateIndex
CREATE UNIQUE INDEX "ResourceQuota_userId_key" ON "ResourceQuota"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ResourceQuota_organizationId_key" ON "ResourceQuota"("organizationId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "Deployment_createdAt_idx" ON "Deployment"("createdAt");

-- CreateIndex
CREATE INDEX "Organization_ownerId_idx" ON "Organization"("ownerId");

-- CreateIndex
CREATE INDEX "RepositoryConnection_githubAccountId_idx" ON "RepositoryConnection"("githubAccountId");

-- CreateIndex
CREATE INDEX "User_createdAt_idx" ON "User"("createdAt");

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GithubAccount" ADD CONSTRAINT "GithubAccount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryConnection" ADD CONSTRAINT "RepositoryConnection_githubAccountId_fkey" FOREIGN KEY ("githubAccountId") REFERENCES "GithubAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResourceQuota" ADD CONSTRAINT "ResourceQuota_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResourceQuota" ADD CONSTRAINT "ResourceQuota_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Starting plans. Administrators edit them afterwards.
INSERT INTO "Plan" ("id", "name", "limits", "isPublic", "updatedAt") VALUES
    ('free', 'Free', '{"organizations":3,"members":3,"projects":3,"services":15,"servicesPerProject":5,"databases":2,"containers":10,"deploymentsPerMonth":200,"buildMinutesPerMonth":500,"concurrentBuilds":1,"buildSeconds":900,"deploySeconds":3600,"maxCpu":1,"maxMemoryMb":1024,"totalCpu":4,"totalMemoryMb":4096,"storageMb":5120,"bandwidthMbPerMonth":102400}', true, CURRENT_TIMESTAMP),
    ('pro', 'Pro', '{"organizations":10,"members":25,"projects":50,"services":250,"servicesPerProject":25,"databases":25,"containers":100,"deploymentsPerMonth":5000,"buildMinutesPerMonth":10000,"concurrentBuilds":4,"buildSeconds":1800,"deploySeconds":7200,"maxCpu":4,"maxMemoryMb":8192,"totalCpu":32,"totalMemoryMb":65536,"storageMb":102400,"bandwidthMbPerMonth":1048576}', true, CURRENT_TIMESTAMP),
    ('enterprise', 'Enterprise', '{"organizations":1000,"members":10000,"projects":10000,"services":100000,"servicesPerProject":1000,"databases":10000,"containers":100000,"deploymentsPerMonth":1000000,"buildMinutesPerMonth":1000000,"concurrentBuilds":50,"buildSeconds":7200,"deploySeconds":21600,"maxCpu":32,"maxMemoryMb":131072,"totalCpu":100000,"totalMemoryMb":1000000000,"storageMb":10485760,"bandwidthMbPerMonth":1000000000}', true, CURRENT_TIMESTAMP);

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Existing organizations belong to their longest-standing owner.
UPDATE "Organization" o SET "ownerId" = (
  SELECT m."userId" FROM "OrganizationMember" m JOIN "Role" r ON r.id = m."roleId"
  WHERE m."organizationId" = o.id AND r."isSystem" AND r.name = 'Owner' ORDER BY m."createdAt", m."userId" LIMIT 1);

-- The first administrator becomes the super administrator. Others keep everything they could do before.
UPDATE "User" SET "adminPermissions" = ARRAY['users.read', 'users.manage', 'tenants.read', 'tenants.manage', 'deployments.read', 'deployments.manage', 'logs.read', 'infrastructure.read', 'infrastructure.manage', 'billing.read', 'billing.manage', 'audit.read', 'settings.manage'] WHERE "isPlatformAdmin";
UPDATE "User" SET "isSuperAdmin" = true WHERE id = (
  SELECT id FROM "User" WHERE "isPlatformAdmin" AND "deletedAt" IS NULL ORDER BY "createdAt", id LIMIT 1);
CREATE UNIQUE INDEX "User_one_super_admin" ON "User" ("isSuperAdmin") WHERE "isSuperAdmin";
ALTER TABLE "User" ADD CONSTRAINT "User_super_admin_is_active" CHECK (NOT "isSuperAdmin" OR ("isPlatformAdmin" AND "suspendedAt" IS NULL AND "deletedAt" IS NULL));
ALTER TABLE "ResourceQuota" ADD CONSTRAINT "ResourceQuota_one_target" CHECK (("userId" IS NULL) <> ("organizationId" IS NULL));

-- The audit log can only grow.
CREATE FUNCTION audit_log_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The audit log cannot be changed';
END $$;
CREATE TRIGGER "AuditLog_append_only" BEFORE UPDATE OR DELETE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();
CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON "AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();

-- Tenant keys must agree with each other, so a row can never mix two tenants.
CREATE UNIQUE INDEX "Project_id_organizationId_key" ON "Project"("id", "organizationId");
CREATE UNIQUE INDEX "Service_id_projectId_key" ON "Service"("id", "projectId");
CREATE UNIQUE INDEX "Environment_id_projectId_key" ON "Environment"("id", "projectId");
CREATE UNIQUE INDEX "RepositoryConnection_id_organizationId_key" ON "RepositoryConnection"("id", "organizationId");
CREATE UNIQUE INDEX "Role_id_organizationId_key" ON "Role"("id", "organizationId");
ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_projectId_organizationId_tenant_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_serviceId_projectId_tenant_fkey" FOREIGN KEY ("serviceId", "projectId") REFERENCES "Service"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Deployment" ADD CONSTRAINT "Deployment_environmentId_projectId_tenant_fkey" FOREIGN KEY ("environmentId", "projectId") REFERENCES "Environment"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Variable" ADD CONSTRAINT "Variable_serviceId_projectId_tenant_fkey" FOREIGN KEY ("serviceId", "projectId") REFERENCES "Service"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Variable" ADD CONSTRAINT "Variable_environmentId_projectId_tenant_fkey" FOREIGN KEY ("environmentId", "projectId") REFERENCES "Environment"("id", "projectId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DatabaseInstance" ADD CONSTRAINT "DatabaseInstance_projectId_organizationId_tenant_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "DatabaseInstance" ADD CONSTRAINT "DatabaseInstance_environmentId_projectId_tenant_fkey" FOREIGN KEY ("environmentId", "projectId") REFERENCES "Environment"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Volume" ADD CONSTRAINT "Volume_projectId_organizationId_tenant_fkey" FOREIGN KEY ("projectId", "organizationId") REFERENCES "Project"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Volume" ADD CONSTRAINT "Volume_environmentId_projectId_tenant_fkey" FOREIGN KEY ("environmentId", "projectId") REFERENCES "Environment"("id", "projectId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Volume" ADD CONSTRAINT "Volume_serviceId_projectId_tenant_fkey" FOREIGN KEY ("serviceId", "projectId") REFERENCES "Service"("id", "projectId") ON DELETE SET NULL ("serviceId") ON UPDATE CASCADE;
ALTER TABLE "Repository" ADD CONSTRAINT "Repository_connectionId_organizationId_tenant_fkey" FOREIGN KEY ("connectionId", "organizationId") REFERENCES "RepositoryConnection"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrganizationMember" ADD CONSTRAINT "OrganizationMember_roleId_organizationId_tenant_fkey" FOREIGN KEY ("roleId", "organizationId") REFERENCES "Role"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_roleId_organizationId_tenant_fkey" FOREIGN KEY ("roleId", "organizationId") REFERENCES "Role"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Build" ADD CONSTRAINT "Build_organizationId_tenant_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Domain" ADD CONSTRAINT "Domain_organizationId_tenant_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Backup" ADD CONSTRAINT "Backup_organizationId_tenant_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_organizationId_tenant_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RepositoryAnalysis" ADD CONSTRAINT "RepositoryAnalysis_organizationId_tenant_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
