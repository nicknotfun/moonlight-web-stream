import type { VideoDecodeUnit } from "./index"

const HEADER_SIZE = 5

export function readWebSocketFrame(packet: Uint8Array, previousTimestamp: number): VideoDecodeUnit | null {
    if (packet.byteLength <= HEADER_SIZE) return null

    // The transport has already skipped the channel byte. Keep the payload
    // as a view into this message's ArrayBuffer instead of copying the frame.
    const header = new DataView(packet.buffer, packet.byteOffset, HEADER_SIZE)
    const timestamp = header.getUint32(1)
    return {
        type: packet[0] === 0 ? "delta" : "key",
        data: packet.subarray(HEADER_SIZE),
        timestampMicroseconds: timestamp,
        // The 32-bit clock wraps after about 71 minutes and resets on reconnect.
        durationMicroseconds: Math.max(0, timestamp - previousTimestamp),
    }
}
