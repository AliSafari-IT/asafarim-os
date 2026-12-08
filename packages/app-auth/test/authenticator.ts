/**
 * A software passkey for tests: one ES256 key pair that answers WebAuthn registration and authentication options the way
 * a platform authenticator does (user present and verified, attestation "none"). Its responses go through
 * `@simplewebauthn/server`'s real verification.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";

import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

export interface SoftPasskey {
  /** base64url */
  credentialId: string;
  /** COSE_Key bytes, as a server stores them. */
  publicKey: Uint8Array;
  /** An authentication response for these options (`/passkey/login/options` or `/passkey/confirm/options`). */
  assert(options: { challenge: string }): Record<string, unknown>;
  /** A registration response for these options (`/passkey/register/options`). */
  attest(options: { challenge: string }): Record<string, unknown>;
}

export function softPasskey(origin: string): SoftPasskey {
  const rpIdHash = createHash("sha256").update(new URL(origin).hostname).digest();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]),
  );
  const rawId = randomBytes(16);
  const credentialId = isoBase64URL.fromBuffer(rawId);
  let counter = 0;

  const authData = (flags: number, attested: Buffer = Buffer.alloc(0)) => {
    counter += 1;
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter);
    return Buffer.concat([rpIdHash, Buffer.from([flags]), c, attested]);
  };
  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const b64 = (b: Uint8Array) => isoBase64URL.fromBuffer(new Uint8Array(b));

  return {
    credentialId,
    publicKey: cose,
    assert({ challenge }) {
      const ad = authData(UP | UV);
      const cd = clientData("webauthn.get", challenge);
      const signature = createSign("sha256")
        .update(Buffer.concat([ad, createHash("sha256").update(cd).digest()]))
        .sign(privateKey);
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: { authenticatorData: b64(ad), clientDataJSON: b64(cd), signature: b64(signature) },
        clientExtensionResults: {},
      };
    },
    attest({ challenge }) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(rawId.length);
      const ad = authData(UP | UV | AT, Buffer.concat([Buffer.alloc(16), len, rawId, Buffer.from(cose)]));
      const attestationObject = isoCBOR.encode(
        new Map<string, unknown>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", ad],
        ]) as never,
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          attestationObject: b64(attestationObject),
          clientDataJSON: b64(clientData("webauthn.create", challenge)),
          transports: ["internal"],
        },
        clientExtensionResults: {},
      };
    },
  };
}
