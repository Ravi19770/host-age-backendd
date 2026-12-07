
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const Domain = require("../models/domains/domains.model");
const User = require("../models/User");

const crawlWebsite = require("./crawler.js");
const {
  validateDomain,
} = require("../models/domains/domains.validation");

const detectTechnology = require("../models/domains/technologyDetector");

const {
  moderateContent,
} = require("../models/domains/contentModeration.service");

const extractText = require("./htmlExtractor");
const { createLead } = require("./bitrix.service");
const cvtplService = require("./cvtpl.service");

const {
  extractWebsiteZip,
  validateWebsiteRoot,
} = require("./websiteZip.service");

const WEBSITE_STORAGE_DIR =
  process.env.WEBSITE_STORAGE_DIR ||
  path.join(process.cwd(), "storage", "websites");

// ==========================================
// COMMON HELPERS
// ==========================================

function createError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizeDomain(domain) {
  if (!domain || typeof domain !== "string") {
    return null;
  }

  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/+$/, "");
}

async function moveFile(source, destination) {
  await fs.promises.mkdir(path.dirname(destination), {
    recursive: true,
    mode: 0o750,
  });

  try {
    await fs.promises.rename(source, destination);
  } catch (error) {
    if (error.code !== "EXDEV") {
      throw error;
    }

    await fs.promises.copyFile(source, destination);
    await fs.promises.unlink(source);
  }
}

async function removeDirectory(target) {
  if (!target) return;

  try {
    await fs.promises.rm(target, {
      recursive: true,
      force: true,
    });
  } catch (error) {
    console.error(
      "Storage cleanup failed:",
      error.message
    );
  }
}

function getWebsiteDeployment(domainRecord) {
  return domainRecord.get("websiteDeployment") || {};
}

function getCvtplStatus(response) {
  const data = response?.data || {};
  const actualData = data.data || data;

  return {
    data: actualData,
    status: String(
      actualData.status ||
        actualData.domain?.status ||
        ""
    )
      .trim()
      .toLowerCase(),
    domainId:
      actualData.domain_id ||
      actualData.domain?.id ||
      actualData.id ||
      null,
  };
}

// ==========================================
// UPLOAD DOMAIN
// ==========================================

exports.uploadDomain = async (
  userId,
  domain,
  zipFile,
  metadata = {}
) => {
  if (!userId) {
    throw createError("UserId is required", 401);
  }

  if (!domain) {
    throw createError("Domain is required", 400);
  }

  if (!zipFile?.path) {
    throw createError("Website ZIP file is required", 400);
  }

  const cleanDomain = normalizeDomain(domain);

  if (
    !cleanDomain ||
    !validateDomain(cleanDomain)
  ) {
    throw createError("Invalid domain format", 400);
  }

  // ==========================================
  // CHECK DUPLICATE DOMAIN
  // ==========================================

  const existing = await Domain.findOne({
    where: {
      domain: cleanDomain,
    },
  });

 if (existing && String(existing.userId) !== String(userId)) {
  throw createError("Domain already belongs to another user", 409);
  }

  // ==========================================
  // UNIQUE OPERATION
  // ==========================================

  const operationId = crypto.randomUUID();

  const verificationToken = crypto
    .randomBytes(32)
    .toString("hex");

  const domainStorage = path.join(
    WEBSITE_STORAGE_DIR,
    String(userId),
    operationId
  );

  const archivePath = path.join(
    domainStorage,
    "website.zip"
  );

  const extractedPath = path.join(
    domainStorage,
    "site"
  );

  let created = null;

  try {
    // ==========================================
    // CREATE STORAGE
    // ==========================================

    await fs.promises.mkdir(domainStorage, {
      recursive: true,
      mode: 0o750,
    });

    // Move uploaded ZIP from temporary storage.
    await moveFile(zipFile.path, archivePath);

    // ==========================================
    // EXTRACT WEBSITE ZIP
    // ==========================================

    const extraction = await extractWebsiteZip(
      archivePath,
      extractedPath
    );

    const indexPath = await validateWebsiteRoot(
      extractedPath
    );

    const indexHtml = await fs.promises.readFile(
      indexPath,
      "utf8"
    );

    const uploadedText = extractText(indexHtml);

    // ==========================================
    // WEBSITE CRAWLER
    // ==========================================

    let websiteContent = {
      html: "",
      status: "failed",
    };

    let technology = {};

    try {
      websiteContent = await crawlWebsite(
        cleanDomain
      );

      if (websiteContent?.html) {
        technology = await detectTechnology(
          cleanDomain
        );
      }
    } catch (error) {
      console.error(
        "Domain crawl failed:",
        error.message
      );
    }

    // ==========================================
    // CONTENT MODERATION
    // ==========================================

    const moderationFlags = {
      adult: false,
      hateSpeech: false,
      gambling: false,
      drugs: false,
    };

    Object.assign(
      moderationFlags,
      moderateContent(uploadedText) || {}
    );

    const isUnsafe = Object.values(
      moderationFlags
    ).some(Boolean);

    const initialStatus = isUnsafe
      ? "rejected"
      : "pending";

    // ==========================================
    // ==========================================
    // CREATE OR UPDATE DOMAIN DATABASE RECORD
    // ==========================================

    const domainRecordData = {
      technology,

      moderation: {
        status: isUnsafe ? "blocked" : "review",
        flags: moderationFlags,
        reason: isUnsafe
          ? "Uploaded website content failed moderation"
          : null,
        flaggedAt: isUnsafe ? new Date() : null,
      },

      crawler: {
        lastCrawledAt: websiteContent?.html
          ? new Date()
          : null,
        crawlStatus: websiteContent?.status || "failed",
        score: 0,
        issues: isUnsafe
          ? Object.keys(moderationFlags).filter(
              (key) => moderationFlags[key]
            )
          : [],
      },

      websiteDeployment: {
        uploadStatus: "uploaded",
        originalFileName: path.basename(
          zipFile.originalname || "website.zip"
        ),
        fileSize: Number(zipFile.size || 0),
        storagePath: archivePath,
        extractionStatus: "completed",
        extractedPath,
        deploymentStatus: "not_started",
        deploymentId: operationId,
        deployedAt: null,
        lastError: null,
        extractedFileCount: extraction.fileCount,
        extractedBytes: extraction.extractedBytes,
        zipTransfer: {
          status: "not_started",
          requestId: `host-age-website-${operationId}`,
          transferredAt: null,
          response: null,
          error: null,
        },
      },
    };

    if (existing) {
      if (String(existing.userId) !== String(userId)) {
        throw createError(
          "Domain already belongs to another user",
          409
        );
      }

      created = await existing.update(domainRecordData);
    } else {
      created = await Domain.create({
        userId,
        domain: cleanDomain,
        verificationToken,
        verified: false,
        status: initialStatus,
        ...domainRecordData,
      });
    }

    // ==========================================
    // CVTPL DOMAIN PROVISIONING
    // ==========================================

    const savedCvtpl = existing
      ? (existing.get("cvtpl") || {})
      : {};

    let cvtplData = existing
      ? {
          provisioned: false,
          status: "pending",
          requestId: `host-age-domain-${created.id}`,
          cvtplDomainId: null,
          dns: null,
          lastError: null,
          provisionedAt: null,
          ...savedCvtpl,
        }
      : {
          provisioned: false,
          status: "pending",
          requestId: `host-age-domain-${created.id}`,
          cvtplDomainId: null,
          dns: null,
          lastError: null,
          provisionedAt: null,
        };

    let hostingStatus = ["active", "deployed"].includes(
      String(cvtplData.status || "").toLowerCase()
    )
      ? cvtplData.status
      : cvtplData.status === "failed"
        ? "failed"
        : "pending";

    if (isUnsafe) {
      cvtplData = {
        ...cvtplData,
        status: "blocked",
        lastError: "Domain rejected by content moderation",
      };
      hostingStatus = "failed";
    } else if (!existing) {
      try {
        const user = await User.findByPk(userId);

        if (!process.env.CVTPL_API_KEY) {
          throw new Error("CVTPL_API_KEY is not configured");
        }

        if (typeof cvtplService.createCvtplDomain !== "function") {
          throw new Error(
            "CVTPL service does not export createCvtplDomain"
          );
        }

        const requestId = cvtplData.requestId;

        const providerResponse = await cvtplService.createCvtplDomain({
          userId,
          domain: created.domain,
          customer: {
            name:
              user?.fullName ||
              user?.name ||
              "Host-Age Customer",
            email: user?.email || null,
          },
          type: "addon",
          requestId,
        });

        const {
          data: actualProviderData,
          status: providerStatus,
          domainId: cvtplDomainId,
        } = getCvtplStatus(providerResponse);

        const active = ["active", "deployed"].includes(providerStatus);

        cvtplData = {
          provisioned: true,
          status: active ? providerStatus : "pending",
          requestId,
          cvtplDomainId,
          dns:
            actualProviderData.dns ||
            actualProviderData.domain?.dns ||
            null,
          lastError: null,
          provisionedAt: new Date(),
        };

        hostingStatus = active ? providerStatus : "pending";
      } catch (error) {
        console.error("CVTPL PROVISIONING ERROR:", {
          domain: created.domain,
          message: error.message,
          status: error.status || null,
        });

        cvtplData = {
          ...cvtplData,
          status: "failed",
          provisioned: false,
          lastError: error.message,
        };

        hostingStatus = "failed";
      }
    } else if (
      !cvtplData.provisioned ||
      !["active", "deployed"].includes(
        String(cvtplData.status || "").toLowerCase()
      )
    ) {
      console.warn(
        "Existing domain CVTPL status needs reconciliation; skipping duplicate provisioning:",
        created.domain,
        cvtplData.status
      );
    }

    await created.update({
      cvtpl: cvtplData,
    });

    // ==========================================
    // CVTPL WEBSITE ZIP TRANSFER
    // ==========================================

    let deployment = getWebsiteDeployment(created);
    const zipRequestId =
      deployment.zipTransfer?.requestId ||
      `host-age-website-${operationId}`;

    if (isUnsafe) {
      deployment = {
        ...deployment,

        deploymentStatus: "not_started",

        lastError:
          "Website rejected by content moderation",

        zipTransfer: {
          ...(deployment.zipTransfer || {}),
          status: "blocked",
          error:
            "Website rejected by content moderation",
        },
      };
    } else if (
      cvtplData.provisioned &&
      ["active", "deployed"].includes(
        String(cvtplData.status || "").toLowerCase()
      )
    ) {
      try {
        if (
          typeof cvtplService.uploadWebsiteZipToCvtpl !==
          "function"
        ) {
          throw new Error(
            "CVTPL service does not export uploadWebsiteZipToCvtpl"
          );
        }

        console.log(
          "========== HOST-AGE CVTPL ZIP TRANSFER =========="
        );

        console.log("Domain:", created.domain);
        console.log(
          "CVTPL Domain ID:",
          cvtplData.cvtplDomainId
        );
        console.log("ZIP Path:", archivePath);

        const transferResponse =
          await cvtplService.uploadWebsiteZipToCvtpl({
            zipPath: archivePath,
            domain: created.domain,
            domainId: cvtplData.cvtplDomainId,
            userId,
            requestId: zipRequestId,
          });

        deployment = {
          ...deployment,

          deploymentStatus: "submitted",
          lastError: null,

          zipTransfer: {
            status: "submitted",
            requestId: zipRequestId,
            transferredAt: new Date(),

            response:
              transferResponse?.data || null,

            error: null,
          },
        };

        console.log(
          "CVTPL ZIP TRANSFER SUCCESS:",
          created.domain
        );
      } catch (error) {
        console.error(
          "CVTPL ZIP TRANSFER FAILED:",
          {
            domain: created.domain,
            message: error.message,
            status: error.status || null,
            response: error.responseData || null,
          }
        );

        deployment = {
          ...deployment,

          deploymentStatus: "failed",
          lastError: error.message,

          zipTransfer: {
            status: "failed",
            requestId: zipRequestId,
            transferredAt: null,

            response:
              error.responseData || null,

            error: error.message,
          },
        };
      }
    } else {
      const transferReason =
        !cvtplData.provisioned
          ? "CVTPL domain provisioning is not successful"
          : "CVTPL domain is not active yet";

      deployment = {
        ...deployment,

        deploymentStatus: "not_started",
        lastError: transferReason,

        zipTransfer: {
          ...(deployment.zipTransfer || {}),

          status: "pending",
          requestId: zipRequestId,

          transferredAt: null,
          response: null,
          error: transferReason,
        },
      };
    }

    await created.update({
      websiteDeployment: deployment,
    });

    // ==========================================
    // BITRIX LEAD CREATION
    // ==========================================

    try {
      const user = await User.findByPk(userId);

      if (user) {
        const bitrixResult = await createLead({
          domain: created.domain,

          name:
            user.fullName ||
            user.name ||
            "Host-Age User",

          email: user.email || null,
          phone: user.phone || null,
        });

        if (
          bitrixResult?.success &&
          bitrixResult.dealId
        ) {
          const updatedCvtpl = {
            ...(created.get("cvtpl") || {}),

            bitrixDealId: String(
              bitrixResult.dealId
            ),
          };

          await created.update({
            cvtpl: updatedCvtpl,
          });

          cvtplData = updatedCvtpl;
        }
      }
    } catch (error) {
      console.error(
        "Bitrix sync failed:",
        error.message
      );
    }

    // ==========================================
    // FINAL RESPONSE
    // ==========================================

    return {
      id: created.id,
      success: true,
      domain: created.domain,
      status: created.status,
      hostingStatus,

      websiteDeployment:
        getWebsiteDeployment(created),

      cvtpl: created.get("cvtpl") || cvtplData,

      technology,
      moderation: moderationFlags,

      crawlStatus: websiteContent.status,
    };
  } catch (error) {
    // ==========================================
    // ERROR HANDLING
    // ==========================================

    if (created) {
      try {
        const currentDeployment =
          getWebsiteDeployment(created);

        await created.update({
          websiteDeployment: {
            ...currentDeployment,
            lastError: error.message,
          },
        });
      } catch (updateError) {
        console.error(
          "Could not update website deployment error:",
          updateError.message
        );
      }
    } else {
      await removeDirectory(domainStorage);
    }

    throw error;
  }
};
