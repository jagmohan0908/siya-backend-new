import {ApiError, requireValue} from './errors.mjs';

// The tenant's serial queue orders deletion and authenticated reads for this customer.
// Only wrapper access state is recorded. Patient records are never edited here.
export function createAccountDeletion({domain, adminToken, records, fetcher}) {
  const unavailable = () => new ApiError(503, 'deletion_unconfirmed', 'Deletion could not be confirmed. Please try again.');
  const read = id => records.read('@account-access', 'shopify-deletion', id);
  const write = (id, state, previous) =>
    records.write('@account-access', 'shopify-deletion', id, {state}, previous?.revision ?? 0);

  async function query(document, id) {
    const response = await fetcher(`https://${domain}/admin/api/2026-07/graphql.json`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': adminToken},
      body: JSON.stringify({query: document, variables: {id}}),
    });
    if (!response.ok) throw unavailable();
    const result = await response.json();
    if (result.errors?.length || !result.data) throw unavailable();
    return result.data;
  }
  async function customer(id) {
    const data = await query('query DeletionCustomer($id: ID!) { customer(id: $id) { id numberOfOrders } }', id);
    if (data.customer !== null && data.customer?.id !== id) throw unavailable();
    return data.customer;
  }
  return {
    async assertActive(id) {
      const record = await read(id);
      if (record?.data.state === 'pending' && await customer(id)) return;
      requireValue(!record || record.data.state === 'active',
        'Account unavailable. If you requested deletion, check its status.', 403, 'account_unavailable');
    },
    async remove(id) {
      requireValue(/^gid:\/\/shopify\/Customer\/[0-9]+$/.test(id), 'Sign in again.', 401, 'unauthenticated');
      let previous = await read(id);
      const receipt = {status: 'deleted', deletedCustomerId: id};
      if (previous?.data.state === 'deleted') return receipt;
      requireValue(adminToken, 'Store account deletion is not configured.', 503, 'deletion_unavailable');
      const profile = await customer(id);
      if (profile === null && previous?.data.state === 'pending') {
        // Shopify may have committed the previous mutation before its response was lost.
        await write(id, 'deleted', previous);
        return receipt;
      }
      if (!profile) throw unavailable();
      if (Number(profile.numberOfOrders) > 0) {
        if (previous?.data.state === 'pending') await write(id, 'active', previous);
        throw new ApiError(409, 'customer_has_orders', 'Shopify cannot delete a customer profile with orders.');
      }
      if (previous?.data.state !== 'pending') previous = await write(id, 'pending', previous);
      const result = await query('mutation DeleteOwnCustomer($id: ID!) { customerDelete(input: {id: $id}) { deletedCustomerId userErrors { field message } } }', id);
      const payload = result.customerDelete;
      if (payload?.deletedCustomerId == null && payload?.userErrors?.length) {
        await write(id, 'active', previous);
        throw new ApiError(409, 'deletion_restricted', 'Shopify could not delete this profile. Please contact support.');
      }
      if (payload?.deletedCustomerId !== id || !Array.isArray(payload.userErrors) || payload.userErrors.length) throw unavailable();
      await write(id, 'deleted', previous);
      return receipt;
    },
  };
}
