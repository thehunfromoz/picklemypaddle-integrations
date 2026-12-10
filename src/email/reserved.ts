/**
 * Email domains that can never be real (RFC 2606 and 6761): example.com, .test, .invalid and the like.
 * Outside production they stand in for customers and clubs, so they are accepted there; nothing is
 * ever emailed to them, and HubSpot refuses them as invalid, so they aren't synced either.
 */
const RESERVED_DOMAIN = /(^|\.)(example\.(com|org|net)|test|invalid|example|localhost)$/;

export const isReservedEmail = (email: string): boolean => RESERVED_DOMAIN.test(email.trim().toLowerCase().slice(email.trim().lastIndexOf('@') + 1));
