const cron = require("node-cron");
const fs = require("fs");

const { sequelize } = require("../config/db");
const Domain = require("../models/domains/domains.model.js");
const cvtplService = require("../services/cvtpl.service");
const { decryptToken } = require("../utils/cvtplTokenCrypto");

let task = null;
let running = false;

const INTERVAL = "*/2 * * * *";
const MAX_RETRY_MINUTES = 60;

function retryDelay(attempt) {
  return Math.min(5 * Math.pow(2, Math.max(0, attempt - 1)), MAX_RETRY_MINUTES);
}

async function saveDomain(domain, cvtpl, deployment) {
  domain.set("cvtpl", cvtpl);
  domain.set("websiteDeployment", deployment);
  await domain.save();
}

async function processDomain(domain) {
  let cvtpl = domain.cvtpl || {};
  let deployment = domain.websiteDeployment || {};

  if (
    deployment.uploadStatus !== "uploaded" ||
    !deployment.storagePath ||
    !cvtpl.statusUrl ||
    !cvtpl.encryptedOperationToken
  ) {
    return;
  }

  const zip = deployment.zipTransfer || {};
  const zipStatus = String(zip.status || "").toLowerCase();

  if (["submitted", "blocked"].includes(zipStatus)) return;

  if (zipStatus === "processing") {
    const processingAt = new Date(zip.processingAt || 0).getTime();
    if (Date.now() - processingAt < 15 * 60 * 1000) return;
  }

  if (zip.nextRetryAt && new Date(zip.nextRetryAt).getTime() > Date.now()) {
    return;
  }

  const operationToken = decryptToken(cvtpl.encryptedOperationToken);

  const snapshot = await cvtplService.getDomainOperationV2({
    statusUrl: cvtpl.statusUrl,
    operationToken,
  });

  const provider = snapshot?.data || snapshot || {};
  const operationStatus = String(provider.status || "").trim().toLowerCase();
  const providerDomain = provider.result?.domain || {};

  cvtpl = {
    ...cvtpl,
    operationStatus,
    lastCheckedAt: new Date(),
    providerStatusSnapshot: snapshot,
    dns: provider.result?.dns || provider.dns || cvtpl.dns || null,
  };

  if (operationStatus === "failed") {
    cvtpl.status = "failed";
    cvtpl.provisioned = false;
    cvtpl.lastError = provider.message || "CVTPL domain provisioning failed";
    await saveDomain(domain, cvtpl, deployment);
    return;
  }

  if (operationStatus !== "completed" ||
      String(providerDomain.status || "").toLowerCase() !== "active") {
    cvtpl.status = operationStatus || "pending";
    await saveDomain(domain, cvtpl, deployment);
    return;
  }

  cvtpl = {
    ...cvtpl,
    status: "active",
    provisioned: true,
    cvtplDomainId: providerDomain.id || cvtpl.cvtplDomainId || null,
    provisionedAt: cvtpl.provisionedAt || new Date(),
    lastError: null,
  };

  if (!fs.existsSync(deployment.storagePath)) {
    deployment = {
      ...deployment,
      deploymentStatus: "failed",
      lastError: "Stored website ZIP file is missing",
      zipTransfer: {
        ...zip,
        status: "failed",
        error: "Stored website ZIP file is missing",
      },
    };

    await saveDomain(domain, cvtpl, deployment);
    return;
  }

  const requestId =
    zip.requestId ||
    `host-age-website-${deployment.deploymentId}`;

  const attemptCount = Number(zip.attemptCount || 0) + 1;

  deployment = {
    ...deployment,
    zipTransfer: {
      ...zip,
      status: "processing",
      requestId,
      attemptCount,
      processingAt: new Date(),
      nextRetryAt: null,
    },
  };

  await saveDomain(domain, cvtpl, deployment);

  try {
    const response = await cvtplService.uploadWebsiteZipToCvtpl({
      zipPath: deployment.storagePath,
      domain: domain.domain,
      domainId: cvtpl.cvtplDomainId,
      userId: domain.userId,
      requestId,
    });

    deployment = {
      ...deployment,
      deploymentStatus: "submitted",
      lastError: null,
      zipTransfer: {
        ...deployment.zipTransfer,
        status: "submitted",
        requestId,
        transferredAt: new Date(),
        response: response?.data || null,
        error: null,
        nextRetryAt: null,
      },
    };

    await saveDomain(domain, cvtpl, deployment);

    console.log("CVTPL AUTOMATIC ZIP SUBMITTED:", domain.domain);
  } catch (error) {
    const delay = retryDelay(attemptCount);

    deployment = {
      ...deployment,
      deploymentStatus: "failed",
      lastError: error.message,
      zipTransfer: {
        ...deployment.zipTransfer,
        status: "failed",
        requestId,
        error: error.message,
        nextRetryAt: new Date(Date.now() + delay * 60 * 1000),
      },
    };

    await saveDomain(domain, cvtpl, deployment);

    console.error("CVTPL AUTOMATIC ZIP FAILED:", {
      domain: domain.domain,
      attempt: attemptCount,
      retryMinutes: delay,
      message: error.message,
    });
  }
}

async function runWorker() {
  if (running) return;
  running = true;

  try {
    const domains = await Domain.findAll({
      where: sequelize.literal(
        `"websiteDeployment"->>'uploadStatus' = 'uploaded'`
      ),
      order: [["createdAt", "ASC"]],
      limit: 500,
    });

    for (const domain of domains) {
      try {
        await processDomain(domain);
      } catch (error) {
        console.error("CVTPL WORKER DOMAIN ERROR:", {
          domain: domain.domain,
          message: error.message,
        });
      }
    }
  } catch (error) {
    console.error("CVTPL WORKER ERROR:", error.message);
  } finally {
    running = false;
  }
}

function startCvtplProvisioningJob() {
  if (task) return task;

  task = cron.schedule(INTERVAL, runWorker);

  console.log("CVTPL AUTOMATIC PROVISIONING WORKER STARTED: every 2 minutes");

  runWorker().catch((error) => {
    console.error("CVTPL WORKER INITIAL RUN ERROR:", error.message);
  });

  return task;
}

function stopCvtplProvisioningJob() {
  if (task) {
    task.stop();
    task = null;
  }
}

module.exports = {
  startCvtplProvisioningJob,
  stopCvtplProvisioningJob,
};
