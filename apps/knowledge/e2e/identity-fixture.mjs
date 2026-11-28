/** UI-only fixture: central-session validation for seeded learners; the OS suite tests real OIDC/login/logout. */
import { createServer } from "node:http";
const issuer = "http://localhost:4198";
createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/.well-known/openid-configuration") {
    res.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
      }),
    );
  } else if (req.url === "/userinfo" && /^Bearer e2e-/.test(req.headers.authorization ?? "")) {
    res.end(JSON.stringify({ sub: req.headers.authorization.slice(7) }));
  } else if (req.url === "/health") {
    res.end("{}");
  } else {
    res.statusCode = 503;
    res.end("{}");
  }
}).listen(4198, "127.0.0.1");
