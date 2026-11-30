'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { proto } = require('@whiskeysockets/baileys');
const { parseRawFields, findBytesField, findVarint } = require('../../src/protobuf');
const { embeddedAudioSize } = require('../../src/whatsapp/send');
const { readStickerAudio } = require('../../src/whatsapp/inspect');
const {
    SOUND_STICKER_MESSAGE_FIELD, STICKER_FIELD_24, STICKER_AUDIO_FIELD, STICKER_AUDIO_TAG,
    attachAudio, detachAudio, installStickerAudioPatch
} = require('../../src/sticker-audio-patch');

const originalMessageEncode = proto.Message.encode;
installStickerAudioPatch(proto);

const sha = Buffer.alloc(32, 7);
const audioBytes = () => proto.Message.AudioMessage.encode(
    proto.Message.AudioMessage.create({ seconds: 9, fileLength: 1234, ptt: false,
        mimetype: 'audio/ogg; codecs=opus', streamingSidecar: Buffer.alloc(10, 5) })).finish();
const encodeSticker = (fileSha256) => Buffer.from(proto.Message.StickerMessage.encode(
    proto.Message.StickerMessage.create({ fileSha256, isAnimated: true, width: 512, height: 512 })).finish());

test('the audio field tag is field 26 with wire type 2', () => {
    assert.equal(STICKER_AUDIO_FIELD, 26);
    assert.equal(STICKER_AUDIO_TAG, 210);
});

test('a registered sticker is encoded with the audio in field 26', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        const field = findBytesField(parseRawFields(encodeSticker(sha)), STICKER_AUDIO_FIELD);
        assert.ok(field, 'field 26 must be present');
        assert.deepEqual(Buffer.from(field.payload), Buffer.from(audio));
    } finally {
        detachAudio(sha);
    }
});

test('other stickers are left untouched', () => {
    attachAudio(sha, audioBytes());
    try {
        const other = encodeSticker(Buffer.alloc(32, 1));
        assert.equal(findBytesField(parseRawFields(other), STICKER_AUDIO_FIELD), undefined);
    } finally {
        detachAudio(sha);
    }
    assert.equal(findBytesField(parseRawFields(encodeSticker(sha)), STICKER_AUDIO_FIELD), undefined,
        'after detaching, the sticker is encoded without audio');
});

test('the audio is still embedded when WhatsApp asks to resend the sticker', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        encodeSticker(sha);
        const resent = findBytesField(parseRawFields(encodeSticker(sha)), STICKER_AUDIO_FIELD);
        assert.ok(resent, 'a second encoding (resend) must carry the audio too');
    } finally {
        detachAudio(sha);
    }
});

test('installing the patch twice does not embed the audio twice', () => {
    installStickerAudioPatch(proto);
    attachAudio(sha, audioBytes());
    try {
        const fields = parseRawFields(encodeSticker(sha)).filter((f) => f.field === STICKER_AUDIO_FIELD);
        assert.equal(fields.length, 1);
    } finally {
        detachAudio(sha);
    }
});

test('a full Message uses the observed native sound-sticker wire format', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        const message = proto.Message.create({ stickerMessage: { fileSha256: sha, isAnimated: true } });
        const encoded = Buffer.from(proto.Message.encode(message).finish());
        assert.equal(embeddedAudioSize(encoded), audio.length);

        const fields = parseRawFields(encoded);
        assert.equal(findBytesField(fields, 26), undefined, 'no ordinary top-level sticker');
        const wrapper = findBytesField(fields, 134);
        assert.ok(wrapper, 'native sound sticker is Message field 134');
        const inner = findBytesField(parseRawFields(wrapper.payload), 1);
        const rawSticker = findBytesField(parseRawFields(inner.payload), 26).payload;
        assert.equal(findVarint(parseRawFields(rawSticker), 24), 0);
        const rawAudio = findBytesField(parseRawFields(rawSticker), 26).payload;
        assert.deepEqual(Buffer.from(proto.Message.AudioMessage.decode(rawAudio).streamingSidecar), Buffer.alloc(10, 5));
        const incoming = readStickerAudio(rawSticker);
        assert.equal(incoming.key, sha.toString('base64'));
        assert.deepEqual(incoming.audio, { seconds: 9, bytes: 1234, ptt: 0 });
    } finally {
        detachAudio(sha);
    }
    const plain = Buffer.from(proto.Message.encode(proto.Message.create({ stickerMessage: { fileSha256: sha } })).finish());
    assert.equal(embeddedAudioSize(plain), null);
});

test('ordinary sticker bytes remain unchanged', () => {
    const plain = { stickerMessage: { fileSha256: Buffer.alloc(32, 3), isAnimated: true } };
    assert.deepEqual(proto.Message.encode(plain).finish(), originalMessageEncode(plain).finish());
});

test('native encoding preserves the caller, quoted context and top-level metadata on retries', () => {
    const audio = audioBytes();
    const contextInfo = { stanzaId: 'REQUEST', participant: '123@s.whatsapp.net', quotedMessage: { conversation: '!a' } };
    const sticker = { fileSha256: sha, isAnimated: true, contextInfo };
    const message = { stickerMessage: sticker, messageContextInfo: { messageSecret: Buffer.alloc(32, 8) } };
    attachAudio(sha, audio);
    try {
        for (let retry = 0; retry < 2; retry++) {
            const encoded = Buffer.from(proto.Message.encode(message).finish());
            const fields = parseRawFields(encoded);
            assert.equal(fields.filter((field) => field.field === SOUND_STICKER_MESSAGE_FIELD).length, 1);
            assert.ok(findBytesField(fields, 35), 'top-level messageContextInfo is preserved');
            const wrapper = findBytesField(fields, SOUND_STICKER_MESSAGE_FIELD);
            const inner = findBytesField(parseRawFields(wrapper.payload), 1);
            const decoded = proto.Message.decode(inner.payload);
            assert.equal(decoded.stickerMessage.contextInfo.stanzaId, 'REQUEST');
            assert.equal(decoded.stickerMessage.contextInfo.quotedMessage.conversation, '!a');
            assert.equal(embeddedAudioSize(encoded), audio.length);
            assert.equal(message.stickerMessage, sticker, 'relayMessage still sees the caller\'s sticker');
            assert.equal(sticker.contextInfo, contextInfo);
        }
    } finally {
        detachAudio(sha);
    }
});

test('the sender\'s other devices receive the native wrapper inside deviceSentMessage', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        const message = {
            deviceSentMessage: {
                destinationJid: '123@s.whatsapp.net',
                message: { stickerMessage: { fileSha256: sha, isAnimated: true } }
            }
        };
        const encoded = Buffer.from(proto.Message.encode(message).finish());
        const device = findBytesField(parseRawFields(encoded), 31);
        const inner = findBytesField(parseRawFields(device.payload), 2);
        assert.ok(findBytesField(parseRawFields(inner.payload), 134));
        assert.equal(embeddedAudioSize(inner.payload), audio.length);
    } finally {
        detachAudio(sha);
    }
});

test('the native wrapper uses the expected field numbers and rejects missing inner audio', () => {
    assert.equal(SOUND_STICKER_MESSAGE_FIELD, 134);
    assert.equal(STICKER_FIELD_24, 24);
    // Message.134 { field 1: empty Message }, as received from an incomplete sender.
    assert.equal(embeddedAudioSize(Buffer.from([0xb2, 0x08, 0x02, 0x0a, 0x00])), null);
});
