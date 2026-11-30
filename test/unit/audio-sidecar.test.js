'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { encryptedStream, getMediaKeys } = require('@whiskeysockets/baileys');
const { createAudioSidecar } = require('../../src/media/audio-sidecar');

for (const length of [5000, 65520, 70000]) {
    test(`streaming tags match Baileys' actual encrypted upload for ${length} bytes`, async () => {
        const audio = Buffer.alloc(length, 42);
        const upload = await encryptedStream(audio, 'audio');
        try {
            const ciphertext = fs.readFileSync(upload.encFilePath).subarray(0, -10);
            const sidecar = await createAudioSidecar(audio, upload.mediaKey, upload.fileEncSha256);
            const { iv, macKey } = await getMediaKeys(upload.mediaKey, 'audio');
            const chunkCount = Math.ceil(ciphertext.length / 65536);
            assert.equal(sidecar.length, chunkCount * 10);
            for (let chunk = 0; chunk < chunkCount; chunk++) {
                const start = chunk * 65536;
                const previous = start === 0 ? iv : ciphertext.subarray(start - 16, start);
                const expected = crypto.createHmac('sha256', macKey).update(previous)
                    .update(ciphertext.subarray(start, start + 65536)).digest().subarray(0, 10);
                assert.deepEqual(sidecar.subarray(chunk * 10, chunk * 10 + 10), expected);
            }
            await assert.rejects(createAudioSidecar(audio, upload.mediaKey, Buffer.alloc(32)), /does not match/);
            await assert.rejects(createAudioSidecar(Buffer.from('different file'), upload.mediaKey, upload.fileEncSha256),
                /does not match/);
        } finally {
            fs.rmSync(upload.encFilePath, { force: true });
        }
    });
}
