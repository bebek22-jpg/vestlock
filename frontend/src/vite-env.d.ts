/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Demeter API key for preprod (see .env.example). */
  readonly DEMETER_API_KEY?: string;
  /** Blockfrost project id for preprod (see .env.example). */
  readonly BLOCKFROST_API_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
