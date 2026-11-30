'use strict';

/**
 * Sound stickers.
 *
 * Native sound stickers use Message field 134, containing field 1 (Message),
 * containing a StickerMessage with field 24 = 0 and field 26 (AudioMessage).
 * Baileys' generated schema omits those fields. Both encoders are patched so
 * relayMessage still sees a sticker and computes the correct media type, while
 * the encrypted bytes include the native wrapper, including on our other devices.
 *
 * The audio to attach is looked up by the sticker's `fileSha256`, so only the
 * sticker that was explicitly registered gets the extra field; every other
 * sticker the library encodes is left untouched.
 *
 * Registrations are kept for an hour instead of being dropped right after the
 * first send: when a recipient's phone fails to decrypt a message, WhatsApp asks
 * the sender to encrypt it again, and that second encoding must carry the audio
 * too, or the resent sticker arrives muted.
 */

const { createTtlCache } = require('./ttl-cache');

/** Native sound-sticker wrapper inside Message (its official name is not yet known). */
const SOUND_STICKER_MESSAGE_FIELD = 134;
/** Required varint field observed as zero in native sound stickers. */
const STICKER_FIELD_24 = 24;
/** Field number of the embedded audio inside `StickerMessage`. */
const STICKER_AUDIO_FIELD = 26;

/** Protobuf tag for field 26 with wire type 2 (length-delimited): (26 << 3) | 2 = 210. */
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;

const PATCHED = Symbol.for('sound-sticker-bot.encode-patched');

/** How long an audio stays attached to its sticker (covers WhatsApp's resend requests). */
const AUDIO_TTL_MS = 60 * 60 * 1000;

/** fileSha256 (base64) -> encoded AudioMessage */
const pendingAudio = createTtlCache({ maxEntries: 200, ttlMs: AUDIO_TTL_MS });

/** @param {Uint8Array} fileSha256 */
const keyOf = (fileSha256) => Buffer.from(fileSha256).toString('base64');

/**
 * Registers the audio that must travel inside the sticker identified by `fileSha256`.
 *
 * @param {Uint8Array} fileSha256 Hash of the uploaded sticker file.
 * @param {Uint8Array} audioMessageBytes Encoded `AudioMessage`.
 */
function attachAudio(fileSha256, audioMessageBytes) {
    pendingAudio.set(keyOf(fileSha256), audioMessageBytes);
}

/** @param {Uint8Array} fileSha256 */
function detachAudio(fileSha256) {
    pendingAudio.del(keyOf(fileSha256));
}

/**
 * Wraps the Message and StickerMessage encoders. Safe to call more than once.
 *
 * @param {any} proto The `proto` namespace exported by Baileys.
 */
function installStickerAudioPatch(proto) {
    const Message = proto.Message;
    if (Message.encode[PATCHED]) return;
    const StickerMessage = Message.StickerMessage;

    const originalEncode = StickerMessage.encode;
    const patchedEncode = function (message, writer) {
        const result = originalEncode.call(this, message, writer);
        if (message && message.fileSha256) {
            const audio = pendingAudio.get(keyOf(message.fileSha256));
            if (audio) {
                result.uint32(STICKER_FIELD_24 << 3).uint32(0);
                result.uint32(STICKER_AUDIO_TAG).bytes(audio);
            }
        }
        return result;
    };
    patchedEncode[PATCHED] = true;
    StickerMessage.encode = patchedEncode;

    const originalMessageEncode = Message.encode;
    const patchedMessageEncode = function (message, writer) {
        const sticker = message && message.stickerMessage;
        const audio = sticker && sticker.fileSha256 && pendingAudio.get(keyOf(sticker.fileSha256));
        if (!audio) return originalMessageEncode.call(this, message, writer);

        // Keep the caller's sticker intact for media routing, quoting and retries.
        const { stickerMessage, ...otherFields } = message;
        const result = originalMessageEncode.call(this, otherFields, writer);
        const inner = originalMessageEncode.call(this, { stickerMessage }).finish();
        return result.uint32((SOUND_STICKER_MESSAGE_FIELD << 3) | 2)
            .fork().uint32(10).bytes(inner).ldelim();
    };
    patchedMessageEncode[PATCHED] = true;
    Message.encode = patchedMessageEncode;
}

module.exports = {
    AUDIO_TTL_MS, SOUND_STICKER_MESSAGE_FIELD, STICKER_FIELD_24, STICKER_AUDIO_FIELD, STICKER_AUDIO_TAG,
    attachAudio, detachAudio, installStickerAudioPatch
};
