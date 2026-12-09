/**
 * Vault data used in autotype operations.
 * `username` and `password` are guaranteed to be not null/undefined.
 */
export interface AutotypeVaultData {
  username: string;
  password: string;
}

/**
 * IPC payload returned by the renderer to execute a specific pending autotype request.
 */
export interface AutotypeExecuteRequest extends AutotypeVaultData {
  requestId?: string;
}
