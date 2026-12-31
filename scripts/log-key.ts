/**
 * Creates a key pair for debug logs:
 *
 *   npm run log-key
 *
 * The private key goes into a file and is never printed. The public key goes
 * into the app, which then seals its logs for it.
 */
import { saveLogKey } from "./log_keys.ts";
import { newLogKey } from "./sealed_log.ts";

const key = await newLogKey();
const path = saveLogKey(key);
console.log(`Private key: ${path}`);
console.log("Keep a copy in a password manager. Without it, logs sealed for it stay unreadable.");
console.log(`Public key for the app: ${key.publicKey}`);
