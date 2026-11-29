import { tenantSponsorId, tenantContractId } from '@/lib/config';
export const workforceScope=()=>`${tenantSponsorId()}:${tenantContractId()}:synthetic-v1`;
