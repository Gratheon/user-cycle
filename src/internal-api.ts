import { createHmac, timingSafeEqual } from 'crypto';

import config from './config/index';
import { logger } from './logger';
import { userModel } from './models/user';
import { sendHiveTransferAcceptedMail, sendHiveTransferInvitationMail } from './send-mail';

type HiveTransferMail = {
    fromUserId: string;
    recipientEmail: string;
    hiveNumber?: number | null;
    /** Absent in calls of older swarm-api versions, which transfer whole hives */
    scope?: 'HIVE' | 'COLONY';
};

const SENDER_NAME_MAX_LENGTH = 60;

function decodePart(part: string): any {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Returns the payload of a call signed by another service, or null.
 * WHY not the router signature: this service is public and that signature is not a secret.
 */
export function verifyServiceToken(token: unknown, action: string): any | null {
    if (typeof token !== 'string' || !config.JWT_KEY) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [header, body, signature] = parts;
    const expected = createHmac('sha256', config.JWT_KEY).update(`${header}.${body}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

    try {
        const claims = decodePart(body);
        const isValid = decodePart(header).alg === 'HS256'
            && claims.aud === `user-cycle/${action}`
            && typeof claims.exp === 'number'
            && claims.exp > Date.now() / 1000;
        return isValid ? claims.payload ?? null : null;
    } catch {
        return null;
    }
}

/**
 * The name is typed by the sender and is mailed from our address to any recipient,
 * so names that look like links or addresses are dropped. The email is always shown.
 */
export function formatSender(user: { email: string; first_name?: string | null; last_name?: string | null }): string {
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!name || name.length > SENDER_NAME_MAX_LENGTH || /[/.:@]/.test(name)) return user.email;
    return `${name} (${user.email})`;
}

async function sendInvitation(sender, { recipientEmail, hiveNumber, scope, token }: HiveTransferMail & { token: string }) {
    if (sender.email.trim().toLowerCase() === recipientEmail.trim().toLowerCase()) {
        return 'OWN_EMAIL';
    }

    const recipientId = await userModel.findByEmail(recipientEmail);
    const recipient = recipientId ? await userModel.getById(recipientId) : null;
    await sendHiveTransferInvitationMail({
        email: recipientEmail,
        sender: formatSender(sender),
        hiveNumber,
        isColony: scope === 'COLONY',
        transferUrl: `${config.hive_transfer_ui_url}/${encodeURIComponent(token)}`,
        lang: recipient?.lang || sender.lang,
    });
}

async function sendAccepted(sender, { recipientEmail, hiveNumber, scope }: HiveTransferMail) {
    await sendHiveTransferAcceptedMail({
        email: sender.email,
        recipient: recipientEmail,
        hiveNumber,
        isColony: scope === 'COLONY',
        lang: sender.lang,
    });
}

export function registerInternalApi(app) {
    const actions = {
        'hive-transfer-invitation': sendInvitation,
        'hive-transfer-accepted': sendAccepted,
    };

    for (const [action, handle] of Object.entries(actions)) {
        app.post(`/internal/${action}`, async (request, reply) => {
            const payload = verifyServiceToken(request.body?.token, action);
            if (!payload) {
                return reply.code(403).send({ code: 'FORBIDDEN' });
            }

            try {
                const sender = await userModel.getById(payload.fromUserId);
                const refusal = sender ? await handle(sender, payload) : 'SENDER_NOT_FOUND';
                if (refusal) {
                    return reply.code(400).send({ code: refusal });
                }
            } catch (error) {
                logger.error('Failed to handle an internal call', { action, error });
                return reply.code(500).send({ code: 'INTERNAL_ERROR' });
            }
            return reply.send({ ok: true });
        });
    }
}
