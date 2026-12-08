/**
 * Google Identity Services（GIS）的最小型別宣告。
 * 只宣告本專案用到的部分，不另外安裝型別套件。
 */
declare namespace google.accounts.oauth2 {
  interface TokenResponse {
    access_token?: string;
    expires_in?: number | string;
    scope?: string;
    error?: string;
    error_description?: string;
  }
  interface ClientConfigError {
    type: 'popup_failed_to_open' | 'popup_closed' | 'unknown';
    message?: string;
  }
  interface TokenClientConfig {
    client_id: string;
    scope: string;
    callback: (resp: TokenResponse) => void;
    error_callback?: (err: ClientConfigError) => void;
    prompt?: '' | 'none' | 'consent' | 'select_account';
  }
  interface OverridableTokenClientConfig {
    prompt?: '' | 'none' | 'consent' | 'select_account';
    login_hint?: string;
  }
  interface TokenClient {
    callback: (resp: TokenResponse) => void;
    error_callback?: (err: ClientConfigError) => void;
    requestAccessToken(config?: OverridableTokenClientConfig): void;
  }
  function initTokenClient(config: TokenClientConfig): TokenClient;
  function hasGrantedAllScopes(resp: TokenResponse, ...scopes: string[]): boolean;
  function revoke(token: string, done?: () => void): void;
}
