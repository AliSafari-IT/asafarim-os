/**
 * A plain SMTP sink on loopback for the real-identity acceptance harness (P2d): identity sends its sign-in codes here
 * (IDENTITY_SMTP_SECURITY=none, which identity allows for a loopback host only) and the specs read them back over HTTP.
 * Synthetic addresses only; nothing is relayed anywhere.
 *
 *   GET  /messages?to=<address>   every message to that address, oldest first: [{ to, subject, text, at }]
 *   GET  /health                  200
 */
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";

/** Start both listeners; resolves once both are bound. */
export async function startMailSink({ smtpPort, httpPort, host = "127.0.0.1" }) {
  const messages = [];

  const smtp = createTcpServer((socket) => {
    let buffer = "";
    let data = null;
    let to = [];
    const say = (line) => socket.write(`${line}\r\n`);
    say("220 mail-sink.e2e ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (data !== null) {
          if (line !== ".") {
            data.push(line.startsWith("..") ? line.slice(1) : line);
            continue;
          }
          const raw = data.join("\r\n");
          const split = raw.indexOf("\r\n\r\n");
          const head = raw.slice(0, split);
          const body = raw.slice(split + 4);
          const encodedSubject = /^Subject: (.*)$/im.exec(head)?.[1] ?? "";
          const b64 = /^=\?UTF-8\?B\?(.*)\?=$/i.exec(encodedSubject);
          const subject = b64 ? Buffer.from(b64[1], "base64").toString("utf8") : encodedSubject;
          const text = /^Content-Transfer-Encoding:\s*base64/im.test(head)
            ? Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8")
            : body;
          for (const rcpt of to) messages.push({ to: rcpt.toLowerCase(), subject, text, at: Date.now() });
          data = null;
          to = [];
          say("250 OK");
          continue;
        }
        const verb = line.split(" ")[0].toUpperCase();
        if (verb === "EHLO" || verb === "HELO") socket.write("250-mail-sink.e2e\r\n250 8BITMIME\r\n");
        else if (verb === "RCPT") {
          to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
          say("250 OK");
        } else if (verb === "DATA") {
          data = [];
          say("354 End data with <CR><LF>.<CR><LF>");
        } else if (verb === "QUIT") {
          say("221 Bye");
          socket.end();
        } else say("250 OK");
      }
    });
    socket.on("error", () => undefined);
  });

  const http = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") return res.writeHead(200).end("ok");
    if (url.pathname === "/messages" && req.method === "GET") {
      const to = (url.searchParams.get("to") ?? "").toLowerCase();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(messages.filter((m) => m.to === to)));
    }
    res.writeHead(404).end();
  });

  await Promise.all([
    new Promise((resolve, reject) => smtp.once("error", reject).listen(smtpPort, host, resolve)),
    new Promise((resolve, reject) => http.once("error", reject).listen(httpPort, host, resolve)),
  ]);
  return { close: () => Promise.all([smtp.close(), http.close()]) };
}
