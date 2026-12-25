// Public payments API: @bdbrown4/agentgate/payments
//
// Optional - a free gateway never imports this. Zero runtime dependencies:
// everything here is built on the core package and node built-ins.
export * from './money.ts';
export * from './contracts.ts';
export { SpendBudget, BudgetExceededError } from './budget.ts';
export type { Reservation, ReservationState, SpendLimit, BudgetOptions } from './budget.ts';
export { PaymentsEngine, termsFingerprint } from './engine.ts';
export type { PaymentOutcome, PayInput, PaymentsEngineOptions } from './engine.ts';
export { mountPayments, PaymentsSurface, InvalidQuote, catalogPrice } from './surface.ts';
export type { PaymentsSurfaceOptions } from './surface.ts';
export { SandboxMethod } from './sandbox.ts';
export type { SandboxBehavior, SandboxLedgerEntry } from './sandbox.ts';
export { mountAcp, AcpSurface, sandboxAcpMerchant, ACP_SNAPSHOT, ACP_SUPPORTED_VERSIONS } from './acp.ts';
export type { AcpSession, AcpOrder, AcpPaymentHandler, AcpMerchantHost, AcpFulfillmentSelection, AcpSurfaceOptions, AcpCheckoutTerms, AcpTotals, AcpLineItem } from './acp.ts';
export { Mpp, SandboxMppMethod, mountMpp, serializeChallenge, parseChallenge, encodeCredential, decodeCredential, encodeReceipt, MppError, MPP_DRAFT, MPP_MCP_BINDING } from './mpp.ts';
export type { MppChallenge, MppCredential, MppReceipt, MppMethod, MppOptions, MppVerification, MppResourceOptions } from './mpp.ts';
export { Ap2Verifier, Ap2Error, AP2_VERSIONS, AP2_HASH_ALG, readCheckoutTotal, checkoutPayload } from './ap2.ts';
export type { Ap2Merchant, Ap2CheckoutView, Ap2VerifierOptions, MandateVerifier, CheckoutVerification, PaymentVerification } from './ap2.ts';
