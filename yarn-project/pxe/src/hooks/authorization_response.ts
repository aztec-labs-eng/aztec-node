/** Authorization was granted. */
type Authorized = { authorized: true };

/** Authorization was denied. */
type Denied = {
  authorized: false;
  /** Reason for denial, included in the error message. */
  reason?: string;
};

/** Result of an authorization hook evaluation. */
export type AuthorizationResponse = Authorized | Denied;
