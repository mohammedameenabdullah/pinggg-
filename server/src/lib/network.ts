import dgram from "node:dgram";

/**
 * This machine's LAN address. "Connecting" a UDP socket sends no packet; it just
 * asks the OS which interface its routing table would use to reach 8.8.8.8.
 */
export function detectLanIp(): Promise<string> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.on("error", () => {
      socket.close();
      resolve("127.0.0.1");
    });
    socket.connect(80, "8.8.8.8", () => {
      const { address } = socket.address();
      socket.close();
      resolve(address);
    });
  });
}
