'use strict';

/*
 * Adapted from createStreamingSidecar in
 * https://github.com/coelhobugado/whatsapp-figurinhas-com-som
 *
 * MIT License
 * Copyright (c) 2026 Gabriel Fonseca Silva
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const crypto = require('node:crypto');
const { getMediaKeys } = require('@whiskeysockets/baileys');

const STREAM_CHUNK_BYTES = 64 * 1024;
const AUTH_TAG_BYTES = 10;

/**
 * Authenticates the encrypted audio chunks used by WhatsApp's streaming player.
 * Verifies the reconstructed upload hash before attaching the chunk tags.
 *
 * @param {Buffer} audio Original Ogg/Opus file.
 * @param {Uint8Array} mediaKey Key returned by the audio upload.
 * @param {Uint8Array} fileEncSha256 Expected hash returned by that same upload.
 * @returns {Promise<Buffer>}
 */
async function createAudioSidecar(audio, mediaKey, fileEncSha256) {
    const { cipherKey, iv, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
    const uploadMac = crypto.createHmac('sha256', macKey).update(iv).update(encrypted)
        .digest().subarray(0, AUTH_TAG_BYTES);
    const reconstructedHash = crypto.createHash('sha256').update(encrypted).update(uploadMac).digest();
    const expectedHash = Buffer.from(fileEncSha256);
    if (expectedHash.length !== reconstructedHash.length || !crypto.timingSafeEqual(expectedHash, reconstructedHash)) {
        throw new Error('Audio streaming metadata does not match the uploaded audio');
    }

    const tags = [];
    for (let offset = 0; offset < encrypted.length; offset += STREAM_CHUNK_BYTES) {
        const previousBlock = offset === 0 ? iv : encrypted.subarray(offset - 16, offset);
        const chunk = encrypted.subarray(offset, offset + STREAM_CHUNK_BYTES);
        tags.push(crypto.createHmac('sha256', macKey).update(previousBlock).update(chunk)
            .digest().subarray(0, AUTH_TAG_BYTES));
    }
    return Buffer.concat(tags);
}

module.exports = { createAudioSidecar };
