jest.mock('./config/index', () => ({
    __esModule: true,
    default: { JWT_KEY: 'test-key', hive_transfer_ui_url: 'https://app.test/hive-transfer' },
}));
jest.mock('./logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));
jest.mock('./models/user', () => ({ userModel: { getById: jest.fn(), findByEmail: jest.fn() } }));
jest.mock('./send-mail', () => ({
    sendHiveTransferInvitationMail: jest.fn(),
    sendHiveTransferAcceptedMail: jest.fn(),
}));

import fastify from 'fastify';
import sign from 'jwt-encode';

import { formatSender, registerInternalApi, verifyServiceToken } from './internal-api';
import { userModel } from './models/user';
import { sendHiveTransferAcceptedMail, sendHiveTransferInvitationMail } from './send-mail';

const INVITATION = 'hive-transfer-invitation';
const ACCEPTED = 'hive-transfer-accepted';
const payload = { fromUserId: '1', recipientEmail: 'new@example.com', hiveNumber: 5, token: 'secret-token' };
const sender = { id: 1, email: 'owner@example.com', first_name: 'Ann', last_name: 'Lee', lang: 'et' };
const inMinute = () => Math.floor(Date.now() / 1000) + 60;

function signToken(claims = {}, key = 'test-key', action = INVITATION) {
    return sign({ aud: `user-cycle/${action}`, exp: inMinute(), payload, ...claims }, key);
}

describe('verifyServiceToken', () => {
    it('returns the payload of a valid call', () => {
        expect(verifyServiceToken(signToken(), INVITATION)).toEqual(payload);
    });

    it.each([
        ['missing', undefined],
        ['malformed', 'a.b'],
        ['foreign key', signToken({}, 'other-key')],
        ['another action', signToken({}, 'test-key', ACCEPTED)],
        ['expired', signToken({ exp: 1 })],
        ['without expiration', signToken({ exp: undefined })],
        ['user session', sign({ user_id: 1 }, 'test-key')],
        ['unsigned', `${signToken().split('.').slice(0, 2).join('.')}.`],
    ])('rejects a token: %s', (_, token) => {
        expect(verifyServiceToken(token, INVITATION)).toBeNull();
    });
});

describe('formatSender', () => {
    it.each([
        [{ first_name: 'Ann', last_name: 'Lee' }, 'Ann Lee (a@b.ee)'],
        [{ first_name: null, last_name: '' }, 'a@b.ee'],
        [{ first_name: 'Win at evil.com', last_name: '' }, 'a@b.ee'],
        [{ first_name: 'x'.repeat(61), last_name: '' }, 'a@b.ee'],
    ])('%j -> %s', (name, expected) => {
        expect(formatSender({ email: 'a@b.ee', ...name })).toBe(expected);
    });
});

describe('hive transfer calls', () => {
    const app = fastify();
    registerInternalApi(app);
    const call = (action: string, token: string) =>
        app.inject({ method: 'POST', url: `/internal/${action}`, payload: { token } });

    beforeEach(() => {
        jest.resetAllMocks();
        (userModel.getById as jest.Mock).mockImplementation(async (id) =>
            String(id) === '1' ? sender : { id: 2, email: payload.recipientEmail, lang: 'de' });
        (userModel.findByEmail as jest.Mock).mockResolvedValue(null);
    });
    afterAll(() => app.close());

    it('invites a newcomer in the language of the sender', async () => {
        const response = await call(INVITATION, signToken());

        expect(response.statusCode).toBe(200);
        expect(sendHiveTransferInvitationMail).toHaveBeenCalledWith({
            email: 'new@example.com',
            sender: 'Ann Lee (owner@example.com)',
            hiveNumber: 5,
            isColony: false,
            transferUrl: 'https://app.test/hive-transfer/secret-token',
            lang: 'et',
        });
    });

    it('answers the same for a registered recipient, but writes in their language', async () => {
        const newcomer = await call(INVITATION, signToken());
        (userModel.findByEmail as jest.Mock).mockResolvedValue(2);
        const registered = await call(INVITATION, signToken());

        expect([registered.statusCode, registered.body]).toEqual([newcomer.statusCode, newcomer.body]);
        expect(sendHiveTransferInvitationMail).toHaveBeenLastCalledWith(expect.objectContaining({ lang: 'de' }));
    });

    it('refuses the own address of the sender', async () => {
        const response = await call(INVITATION, signToken({ payload: { ...payload, recipientEmail: 'Owner@Example.com' } }));

        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ code: 'OWN_EMAIL' });
        expect(sendHiveTransferInvitationMail).not.toHaveBeenCalled();
    });

    it('reports a mail failure', async () => {
        (sendHiveTransferInvitationMail as jest.Mock).mockRejectedValue(new Error('SES is down'));
        expect((await call(INVITATION, signToken())).statusCode).toBe(500);
    });

    it('notifies the previous owner', async () => {
        const response = await call(ACCEPTED, signToken({}, 'test-key', ACCEPTED));

        expect(response.statusCode).toBe(200);
        expect(sendHiveTransferAcceptedMail).toHaveBeenCalledWith({
            email: 'owner@example.com', recipient: 'new@example.com', hiveNumber: 5, isColony: false, lang: 'et',
        });
    });

    it('tells a colony from a whole hive', async () => {
        const colony = { payload: { ...payload, scope: 'COLONY' } };
        await call(INVITATION, signToken(colony));
        await call(ACCEPTED, signToken(colony, 'test-key', ACCEPTED));

        for (const mail of [sendHiveTransferInvitationMail, sendHiveTransferAcceptedMail]) {
            expect(mail).toHaveBeenCalledWith(expect.objectContaining({ isColony: true }));
        }
    });

    it('rejects unsigned calls', async () => {
        expect((await call(INVITATION, 'nope')).statusCode).toBe(403);
        expect(userModel.getById).not.toHaveBeenCalled();
    });
});
