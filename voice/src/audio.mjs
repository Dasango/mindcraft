export function encodeWav(pcm16Buffer, sampleRate = 24000, channels = 1) {
    const dataLength = pcm16Buffer.length;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataLength, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataLength, 40);
    return Buffer.concat([header, pcm16Buffer]);
}

export function decodeWav(wavBuffer) {
    if (wavBuffer.length < 44 || wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('Invalid WAV header');
    }
    let offset = 12;
    let sampleRate = 16000;
    let channels = 1;
    let bitsPerSample = 16;
    let audioFormat = 1;
    let pcm = null;
    while (offset + 8 <= wavBuffer.length) {
        const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
        const chunkSize = wavBuffer.readUInt32LE(offset + 4);
        const chunkStart = offset + 8;
        if (chunkId === 'fmt ' && chunkStart + 16 <= wavBuffer.length) {
            audioFormat = wavBuffer.readUInt16LE(chunkStart);
            channels = wavBuffer.readUInt16LE(chunkStart + 2);
            sampleRate = wavBuffer.readUInt32LE(chunkStart + 4);
            bitsPerSample = wavBuffer.readUInt16LE(chunkStart + 14);
        } else if (chunkId === 'data') {
            pcm = wavBuffer.subarray(chunkStart, Math.min(wavBuffer.length, chunkStart + chunkSize));
            break;
        }
        offset = chunkStart + chunkSize + (chunkSize % 2);
    }
    if (!pcm || audioFormat !== 1 || bitsPerSample !== 16) {
        throw new Error('Unsupported WAV format; expected 16-bit PCM');
    }
    return { pcm, sampleRate, channels, bitsPerSample };
}

export function toMonoPcm16(pcm, channels) {
    if (channels <= 1) return pcm;
    const frameCount = Math.floor(pcm.length / (2 * channels));
    const out = Buffer.allocUnsafe(frameCount * 2);
    for (let i = 0; i < frameCount; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
            sum += pcm.readInt16LE((i * channels + c) * 2);
        }
        out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / channels))), i * 2);
    }
    return out;
}

export function resamplePcm16(pcm, fromRate, toRate) {
    if (fromRate === toRate) return pcm;
    const inSamples = Math.floor(pcm.length / 2);
    const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
    const out = Buffer.allocUnsafe(outSamples * 2);
    const ratio = fromRate / toRate;
    for (let i = 0; i < outSamples; i++) {
        const srcPos = i * ratio;
        const idx = Math.floor(srcPos);
        const frac = srcPos - idx;
        const s0 = pcm.readInt16LE(Math.min(idx, inSamples - 1) * 2);
        const s1 = pcm.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
        const sample = Math.round(s0 + (s1 - s0) * frac);
        out.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
    }
    return out;
}

export function wavToPcm16k(wavBuffer) {
    const decoded = decodeWav(wavBuffer);
    const mono = toMonoPcm16(decoded.pcm, decoded.channels);
    return resamplePcm16(mono, decoded.sampleRate, 16000);
}

export function chunkBuffer(buf, chunkBytes) {
    const chunks = [];
    for (let offset = 0; offset < buf.length; offset += chunkBytes) {
        chunks.push(buf.subarray(offset, Math.min(buf.length, offset + chunkBytes)));
    }
    return chunks;
}
