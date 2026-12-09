
const EmailPage = require("../models/EmailPage");
const Domain = require("../models/domains/domains.model");

const {
    updateDealWithEmail,
} = require("../services/bitrix.service");

const {
    submitCvtplEmailRequest,
} = require("../services/cvtpl.service");

// ========================================
// CREATE BUSINESS EMAIL REQUEST
// ========================================

exports.createEmailPage = async (req, res) => {
    try {
        console.log("========== EMAIL REQUEST ==========");

        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Authentication required",
            });
        }

        const {
            domain,
            username,
            email,
            quota,
            purpose,
        } = req.body;

        if (
            typeof domain !== "string" ||
            !domain.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Domain is required",
            });
        }

        if (
            typeof username !== "string" ||
            !/^[a-zA-Z0-9._-]+$/.test(username.trim())
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid email username is required",
            });
        }

        const normalizedDomain = domain.trim().toLowerCase();
        const normalizedUsername = username.trim();

        const emailAddress = email
            ? email.trim().toLowerCase()
            : `${normalizedUsername}@${normalizedDomain}`;

        if (
            emailAddress !==
            `${normalizedUsername}@${normalizedDomain}`.toLowerCase()
        ) {
            return res.status(400).json({
                success: false,
                message: "Email address does not match domain and username",
            });
        }

        const requestedQuota = Number(quota) || 5;

        if (
            !Number.isFinite(requestedQuota) ||
            requestedQuota <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid email quota",
            });
        }

        // Verify that the domain belongs to this user.
        const domainRecord = await Domain.findOne({
            where: {
                userId,
                domain: normalizedDomain,
            },
        });

        if (!domainRecord) {
            return res.status(404).json({
                success: false,
                message: "Domain not found for this account",
            });
        }

        // Check for an existing request.
        const existing = await EmailPage.findOne({
            where: {
                email: emailAddress,
            },
        });

        if (existing) {
            return res.status(409).json({
                success: false,
                message: "This email request already exists.",
                data: existing,
            });
        }

        // STEP 1: Save the request in Host-Age.
        const emailRequest = await EmailPage.create({
            userId,
            domain: normalizedDomain,
            username: normalizedUsername,
            email: emailAddress,
            quota: requestedQuota,
            purpose: purpose || "Business email",
            status: "pending",
        });

        console.log("EMAIL REQUEST SAVED:", {
            requestId: emailRequest.id,
            email: emailAddress,
            domain: normalizedDomain,
        });

        // STEP 2: Submit the request to CVTPL.
        let cvtplResult;

        try {
            cvtplResult = await submitCvtplEmailRequest({
                userId,
                domain: normalizedDomain,
                username: normalizedUsername,
                email: emailAddress,
                quota: requestedQuota,
                purpose: purpose || "Business email",
                requestId: String(emailRequest.id),
            });

            console.log("CVTPL EMAIL REQUEST ACCEPTED:", {
                requestId: emailRequest.id,
                status: cvtplResult.status,
            });

        } catch (cvtplError) {
            console.error("CVTPL EMAIL SUBMISSION FAILED:", {
                requestId: emailRequest.id,
                status: cvtplError.status,
                message: cvtplError.message,
            });

            // The request is saved locally, but CVTPL
            // has not confirmed acceptance.
            return res.status(502).json({
                success: false,
                saved: true,
                cvtplSubmitted: false,
                message:
                    "Email request saved, but CVTPL submission failed.",
                requestId: emailRequest.id,
                error:
                    process.env.NODE_ENV === "development"
                        ? cvtplError.message
                        : undefined,
            });
        }

        // STEP 3: Sync Bitrix independently.
        try {
            const cvtplData = domainRecord.get("cvtpl") || {};
            const dealId = cvtplData.bitrixDealId;

            if (dealId) {
                await updateDealWithEmail({
                    dealId,
                    email: emailAddress,
                    emailStatus: "Pending",
                    emailQuota: requestedQuota,
                    domain: normalizedDomain,
                });

                console.log(
                    "BITRIX EMAIL SYNC SUCCESSFUL:",
                    dealId
                );
            } else {
                console.warn(
                    "BITRIX SYNC SKIPPED: Deal ID not found"
                );
            }

        } catch (bitrixError) {
            // Bitrix failure must not undo a CVTPL submission.
            console.error(
                "BITRIX EMAIL SYNC FAILED:",
                bitrixError.message
            );
        }

        // STEP 4: Respond only after CVTPL accepts.
        return res.status(201).json({
            success: true,
            saved: true,
            cvtplSubmitted: true,
            cvtplStatus: cvtplResult.status,
            message:
                "Email request successfully submitted to CVTPL.",
            data: emailRequest,
        });

    } catch (err) {
        console.error("CREATE EMAIL REQUEST ERROR:", {
            message: err.message,
            stack: err.stack,
        });

        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
            error:
                process.env.NODE_ENV === "development"
                    ? err.message
                    : undefined,
        });
    }
};


// ========================================
// GET ALL EMAIL REQUESTS
// ========================================

exports.getEmailPages = async (req, res) => {
    try {
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Authentication required",
            });
        }

        const requests = await EmailPage.findAll({
            where: { userId },
            order: [["createdAt", "DESC"]],
        });

        return res.status(200).json({
            success: true,
            count: requests.length,
            data: requests,
        });

    } catch (err) {
        console.error("GET EMAIL REQUESTS ERROR:", err.message);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
        });
    }
};


// ========================================
// DELETE EMAIL REQUEST
// ========================================

exports.deleteEmailPage = async (req, res) => {
    try {
        const { id } = req.params;

        const deleted = await EmailPage.destroy({
            where: { id },
        });

        if (!deleted) {
            return res.status(404).json({
                success: false,
                message: "Email request not found",
            });
        }

        return res.status(200).json({
            success: true,
            message: "Email request deleted successfully",
        });

    } catch (err) {
        console.error("DELETE EMAIL REQUEST ERROR:", err.message);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
        });
    }
};
