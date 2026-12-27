'use strict';

/**
 * ============================================================
 * My School Transaction Engine v4
 * ============================================================
 * Banking Style Processing Engine
 *
 * Features
 * ------------------------------------------------------------
 * ✓ Same API
 * ✓ Wallet Lock
 * ✓ Partner Lock
 * ✓ Global Transaction Numbers
 * ✓ Wallet Ledger
 * ✓ Partner Ledger
 * ✓ Wallet Audit
 * ✓ Rollback Engine v2
 * ✓ Automatic Cleanup
 * ✓ First Come First Served
 * ✓ Crash Safe
 * ============================================================
 */

const { db } = require('./firebase');

/**
 * ============================================================
 * Helpers
 * ============================================================
 */

function now() {
    return Date.now();
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * ============================================================
 * Generate Global Sequential Transaction Number
 * ============================================================
 */

async function nextTransactionNumber() {

    const counterRef =
        db.ref("systemCounters/walletTransactions");

    const result =
        await counterRef.transaction(current => {

            current = Number(current || 0);

            return current + 1;

        });

    if (!result.committed) {

        throw new Error(
            "Unable to generate transaction number."
        );

    }

    return result.snapshot.val();

}

/**
 * ============================================================
 * Wallet Lock
 * ============================================================
 */

async function acquireWalletLock(schoolId) {

    const lockRef =
        db.ref(`walletLocks/${schoolId}`);

    const timeout = 10000;

    const started = now();

    while (true) {

        const result =
            await lockRef.transaction(lock => {

                if (
                    !lock ||
                    (lock.expiresAt || 0) < now()
                ) {

                    return {

                        locked: true,

                        createdAt: now(),

                        expiresAt: now() + timeout

                    };

                }

                return;

            });

        if (result.committed) {

            return;

        }

        if (now() - started >= timeout) {

            throw new Error(
                "Another wallet transaction is currently being processed. Please wait a few seconds."
            );

        }

        await sleep(100);

    }

}

async function releaseWalletLock(schoolId) {

    try {

        await db
            .ref(`walletLocks/${schoolId}`)
            .remove();

    } catch (err) {

        console.error(
            "Wallet lock release failed:",
            err.message
        );

    }

}

/**
 * ============================================================
 * Partner Lock
 * ============================================================
 */

async function acquirePartnerLock(partnerId) {

    const lockRef =
        db.ref(`partnerLocks/${partnerId}`);

    const timeout = 10000;

    const started = now();

    while (true) {

        const result =
            await lockRef.transaction(lock => {

                if (
                    !lock ||
                    (lock.expiresAt || 0) < now()
                ) {

                    return {

                        locked: true,

                        createdAt: now(),

                        expiresAt: now() + timeout

                    };

                }

                return;

            });

        if (result.committed) {

            return;

        }

        if (now() - started >= timeout) {

            throw new Error(
                "Partner account is currently busy."
            );

        }

        await sleep(100);

    }

}

async function releasePartnerLock(partnerId) {

    try {

        await db
            .ref(`partnerLocks/${partnerId}`)
            .remove();

    } catch (err) {

        console.error(
            "Partner lock release failed:",
            err.message
        );

    }

}

/**
 * ============================================================
 * Wallet Ledger
 * ============================================================
 */

async function writeWalletLedger({

    transactionId,
    schoolId,
    type,
    amount,
    openingBalance,
    closingBalance,
    description,
    reference = "",
    status = "completed"

}) {

    const ref =
        db.ref(`walletLedger/${schoolId}/${transactionId}`);

    await ref.set({

        transactionId,

        schoolId,

        type,

        amount,

        openingBalance,

        closingBalance,

        description,

        reference,

        status,

        timestamp: now()

    });

    return ref;

}

/**
 * ============================================================
 * Partner Ledger
 * ============================================================
 */

async function writePartnerLedger({

    transactionId,
    partnerId,
    amount,
    openingBalance,
    closingBalance,
    transactionMeta = {}

}) {

    const ref =
        db.ref(`partnerLedger/${partnerId}/${transactionId}`);

    await ref.set({

        transactionId,

        partnerId,

        amount,

        openingBalance,

        closingBalance,

        ...transactionMeta,

        timestamp: now()

    });

    return ref;

}

/**
 * ============================================================
 * Wallet Audit
 * ============================================================
 */

async function logWalletAudit(data) {

    const ref =
        db.ref("walletAudit").push();

    await ref.set({

        ...data,

        timestamp: now()

    });

    return ref;

}

/**
 * ============================================================
 * Rollback Helpers
 * ============================================================
 */

async function rollbackWallet(walletRef, walletSnapshot) {

    if (!walletSnapshot) return;

    await walletRef.set(walletSnapshot);

}

async function deleteIfExists(ref) {

    if (!ref) return;

    try {

        await ref.remove();

    } catch (err) {

        console.error(
            "Rollback cleanup failed:",
            err.message
        );

    }

}

/**
 * ============================================================
 * Rollback Context
 * ============================================================
 */

function createRollbackContext() {

    return {

        walletSnapshot: null,

        walletRef: null,

        walletLedgerRef: null,

        walletTransactionRef: null,

        auditRef: null,

        partnerLedgerRef: null,

        partnerTransactionRef: null

    };

}

/**
 * ============================================================
 * Core Wallet Processor
 * Rollback Engine v2
 * ============================================================
 */

async function processWalletTransaction({

    schoolId,
    type,
    amount,
    description,
    reference = ""

}) {

    await acquireWalletLock(schoolId);

    const rollback = createRollbackContext();

    try {

        rollback.walletRef =
            db.ref(`schoolWallet/${schoolId}`);

        const snap =
            await rollback.walletRef.once("value");

        let wallet = snap.exists()
            ? snap.val()
            : {

                balance: 0,

                totalDeposited: 0,

                totalSpent: 0,

                pendingDeposit: 0

            };

        rollback.walletSnapshot =
            JSON.parse(JSON.stringify(wallet));

        // Heal any non-numeric values already stored on the wallet node
        // (a NaN here makes Firebase reject the whole update).
        const safeNum = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
        amount = safeNum(amount);
        wallet.balance = safeNum(wallet.balance);
        wallet.totalDeposited = safeNum(wallet.totalDeposited);
        wallet.totalSpent = safeNum(wallet.totalSpent);
        wallet.pendingDeposit = safeNum(wallet.pendingDeposit);

        const openingBalance =
            Number(wallet.balance || 0);

        if (
            type === "debit" &&
            openingBalance < amount
        ) {

            throw new Error(
                `Insufficient wallet balance. Available: ₦${openingBalance.toLocaleString()}`
            );

        }

        const serial =
            await nextTransactionNumber();

        const transactionId =
            `${type === "credit" ? "CR" : "DR"}-${serial}`;

        let closingBalance = openingBalance;

        if (type === "credit") {

            closingBalance += amount;

            wallet.totalDeposited =
                (wallet.totalDeposited || 0) + amount;

            wallet.pendingDeposit =
                Math.max(
                    0,
                    (wallet.pendingDeposit || 0) - amount
                );

        } else {

            closingBalance -= amount;

            wallet.totalSpent =
                (wallet.totalSpent || 0) + amount;

        }

        wallet.balance = closingBalance;
        wallet.lastActivity = now();

        await rollback.walletRef.update(wallet);

        rollback.walletLedgerRef =
            await writeWalletLedger({

                transactionId,

                schoolId,

                type,

                amount,

                openingBalance,

                closingBalance,

                description,

                reference

            });

        rollback.walletTransactionRef =
            db.ref(`walletTransactions/${schoolId}`).push();

        const normalizedDescription = String(description || '').trim();
        const descriptionLower = normalizedDescription.toLowerCase();
        const activity = descriptionLower.includes('result pin')
            ? 'result_pin_generation'
            : descriptionLower.includes('fee pin')
                ? 'fee_pin_generation'
                : descriptionLower.includes('deposit')
                    ? 'wallet_deposit'
                    : type === 'debit' ? 'wallet_spend' : 'wallet_credit';

        await rollback.walletTransactionRef.set({

            transactionId,

            type,

            amount,

            description: normalizedDescription || (type === 'debit' ? 'Wallet spend' : 'Wallet credit'),

            activity,

            reference,

            balanceBefore: openingBalance,

            balanceAfter: closingBalance,

            timestamp: now()

        });

        rollback.auditRef =
            await logWalletAudit({

                transactionId,

                schoolId,

                type,

                amount,

                description,

                reference,

                openingBalance,

                closingBalance

            });

        return {

            transactionId,

            balance: closingBalance

        };

    } catch (err) {

        await rollbackWallet(

            rollback.walletRef,

            rollback.walletSnapshot

        );

        await deleteIfExists(
            rollback.walletLedgerRef
        );

        await deleteIfExists(
            rollback.walletTransactionRef
        );

        await deleteIfExists(
            rollback.auditRef
        );

        throw err;

    } finally {

        await releaseWalletLock(schoolId);

    }

}

/**
 * ============================================================
 * Public Wallet API
 * ============================================================
 */

async function deductWallet(
    schoolId,
    amount,
    description
) {

    const result =
        await processWalletTransaction({

            schoolId,

            type: "debit",

            amount,

            description

        });

    return result.balance;

}

async function creditWallet(
    schoolId,
    amount,
    description,
    reference = ""
) {

    const result =
        await processWalletTransaction({

            schoolId,

            type: "credit",

            amount,

            description,

            reference

        });

    return result.balance;

}

/**
 * ============================================================
 * Partner Earnings Engine
 * Rollback Version 2
 * ============================================================
 */

async function incrementPartnerEarnings(

    partnerId,
    amount,
    transactionMeta = {}

) {

    await acquirePartnerLock(partnerId);

    const rollback = {

        earningsRef: null,

        earningsSnapshot: null,

        partnerLedgerRef: null,

        partnerTransactionRef: null

    };

    try {

        rollback.earningsRef =
            db.ref(`partnerEarnings/${partnerId}`);

        const snap =
            await rollback.earningsRef.once("value");

        let earnings = snap.exists()
            ? snap.val()
            : {

                balance: 0,

                totalEarned: 0

            };

        rollback.earningsSnapshot =
            JSON.parse(JSON.stringify(earnings));

        const openingBalance =
            Number(earnings.balance || 0);

        const closingBalance =
            openingBalance + amount;

        earnings.balance = closingBalance;

        earnings.totalEarned =
            (earnings.totalEarned || 0) + amount;

        earnings.lastActivity = now();

        await rollback.earningsRef.update(earnings);

        const serial =
            await nextTransactionNumber();

        const transactionId =
            `COM-${serial}`;

        rollback.partnerTransactionRef =
            db.ref(`partnerTransactions/${partnerId}`).push();

        await rollback.partnerTransactionRef.set({

            transactionId,

            amount,

            balanceBefore: openingBalance,

            balanceAfter: closingBalance,

            ...transactionMeta,

            timestamp: now()

        });

        rollback.partnerLedgerRef =
            await writePartnerLedger({

                transactionId,

                partnerId,

                amount,

                openingBalance,

                closingBalance,

                transactionMeta

            });

        return closingBalance;

    }
    catch (err) {

        if (
            rollback.earningsRef &&
            rollback.earningsSnapshot
        ) {

            await rollback.earningsRef.set(
                rollback.earningsSnapshot
            );

        }

        await deleteIfExists(
            rollback.partnerTransactionRef
        );

        await deleteIfExists(
            rollback.partnerLedgerRef
        );

        throw err;

    }
    finally {

        await releasePartnerLock(partnerId);

    }

}

/**
 * ============================================================
 * Transaction Integrity Checker
 * ============================================================
 */

async function verifyWalletBalance(schoolId) {

    const walletRef =
        db.ref(`schoolWallet/${schoolId}`);

    const ledgerRef =
        db.ref(`walletLedger/${schoolId}`);

    const walletSnap =
        await walletRef.once("value");

    const ledgerSnap =
        await ledgerRef.once("value");

    if (!walletSnap.exists()) {

        return false;

    }

    const wallet =
        walletSnap.val();

    const ledger =
        ledgerSnap.exists()
            ? Object.values(ledgerSnap.val())
            : [];

    if (ledger.length === 0) {

        return true;

    }

    ledger.sort((a, b) =>
        a.timestamp - b.timestamp
    );

    const last =
        ledger[ledger.length - 1];

    return Number(wallet.balance || 0) ===
        Number(last.closingBalance || 0);

}

/**
 * ============================================================
 * Partner Integrity Checker
 * ============================================================
 */

async function verifyPartnerBalance(partnerId) {

    const earningsRef =
        db.ref(`partnerEarnings/${partnerId}`);

    const ledgerRef =
        db.ref(`partnerLedger/${partnerId}`);

    const earningsSnap =
        await earningsRef.once("value");

    const ledgerSnap =
        await ledgerRef.once("value");

    if (!earningsSnap.exists()) {

        return false;

    }

    const earnings =
        earningsSnap.val();

    const ledger =
        ledgerSnap.exists()
            ? Object.values(ledgerSnap.val())
            : [];

    if (ledger.length === 0) {

        return true;

    }

    ledger.sort((a, b) =>
        a.timestamp - b.timestamp
    );

    const last =
        ledger[ledger.length - 1];

    return Number(earnings.balance || 0) ===
        Number(last.closingBalance || 0);

}

/**
 * ============================================================
 * Exports
 * ============================================================
 */

module.exports = {

    deductWallet,

    creditWallet,

    incrementPartnerEarnings,

    verifyWalletBalance,

    verifyPartnerBalance

};
