import { StringDecoder } from "node:string_decoder";
/** Untrusted container protocol. No host paths, shell commands or Docker operations. */
export class DockerWire {
    input;
    output;
    buffer = "";
    decoder = new StringDecoder("utf8");
    constructor(input, output, receive, failed) {
        this.input = input;
        this.output = output;
        input.on("data", chunk => {
            try {
                this.buffer += this.decoder.write(chunk);
                let end;
                while ((end = this.buffer.indexOf("\n")) >= 0) {
                    const line = this.buffer.slice(0, end);
                    this.buffer = this.buffer.slice(end + 1);
                    if (Buffer.byteLength(line) > 256 * 1024)
                        throw new Error("Container frame exceeded its limit.");
                    const packet = JSON.parse(line);
                    if (!packet || typeof packet.type !== "string")
                        throw new Error("Invalid container frame.");
                    receive(packet);
                }
                if (Buffer.byteLength(this.buffer) > 256 * 1024)
                    throw new Error("Container frame exceeded its limit.");
            }
            catch {
                failed(new Error("Invalid container protocol frame."));
            }
        });
        input.on("error", failed);
        output.on("error", failed);
    }
    send(packet) {
        const line = JSON.stringify(packet) + "\n";
        if (!this.output.writable || this.output.destroyed || Buffer.byteLength(line) > 256 * 1024 || this.output.writableLength > 4 * 1024 * 1024)
            throw new Error("Container connection is unavailable or its backlog is full.");
        this.output.write(line);
    }
}
//# sourceMappingURL=docker-wire.js.map