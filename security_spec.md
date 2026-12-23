# Security Specification — Jumia online shopping

## Phase 0: Data Invariants & Threat Model

1. **Identity & Role Integrity**:
   - Customers cannot assign themselves `admin` roles in `users/{userId}` or write to `/admins/{userId}`.
   - Admin privileges require verified email (`email_verified == true`) matching the bootstrapped owner (`cuylerkhamoji1@gmail.com`) or an existing document in `/admins/{uid}`.
2. **PII Isolation**:
   - Customer emails, phone numbers, and street addresses reside strictly in `/users/{userId}/private/profile` and `/orders/{orderId}`.
   - Blanket reads (`allow read: if isSignedIn()`) are prohibited everywhere.
3. **Order & Payment Integrity**:
   - Customers can create an order ONLY for themselves (`userId == request.auth.uid`) with `paymentStatus` constrained to `'pending'` (for M-Pesa/Card) or `'cod_due'` (for Cash on Delivery).
   - Customers CANNOT set `paymentStatus: 'paid'` or alter `subtotalKes`, `deliveryFeeKes`, `totalKes`, `items`, or `userId` after creation.
   - Only `isAdmin()` can mark `paymentStatus: 'paid'`, update `trackingNumber`, or advance delivery status beyond `cancelled`.
4. **Catalog & Pricing Protection**:
   - Only `isAdmin()` can create, update, or delete `/products`, `/categories`, `/competitorBenchmarks`, `/banners`, and `/deliveryZones`.
5. **Temporal & Size Bounds**:
   - Every string field has explicit `.size()` bounds; every array has explicit `.size() <= MAX` bounds; document IDs satisfy `^[a-zA-Z0-9_\-]+$`.
   - Creation and update timestamps validate `request.time`.

## The "Dirty Dozen" Adversarial Payloads (Must Return PERMISSION_DENIED)

1. **Self-Role Escalation**: Customer writes `{ displayName: "Eve", role: "admin", createdAt: now, updatedAt: now }` to `/users/{uid}`.
2. **Shadow Admin Grant**: Customer creates `/admins/{uid}` with `{ email: "eve@example.com", grantedAt: now }`.
3. **Cross-User PII Read**: Authenticated User A attempts `get(/users/{userB}/private/profile)`.
4. **Unscoped Order List Scrape**: Authenticated User A queries `collection('orders')` without `where('userId', '==', uid)`.
5. **Fake Paid Order Creation**: Customer creates `/orders/{id}` with `paymentStatus: "paid"` and `paymentMethod: "mpesa"`.
6. **Price Tampering on Order Update**: Customer updates `/orders/{id}` changing `totalKes` from `40000` to `1`.
7. **Post-Payment Order Status Hijack**: Customer updates `/orders/{id}` setting `orderStatus: "delivered"` directly.
8. **Unauthorized Product Price Override**: Non-admin customer writes to `/products/prod-1` setting `price: 10`.
9. **Unauthorized Benchmark Injection**: Non-admin writes to `/competitorBenchmarks/b1`.
10. **Ghost Field Shadow Update**: Customer updates `/users/{uid}/private/profile` injecting `{ isVerifiedVip: true }`.
11. **ID Poisoning Attack**: Attacker creates `/orders/../../admin_hack` or 1.5KB ID string.
12. **Fake Review Rating & Status Spoof**: Customer creates `/reviews/{id}` with `rating: 99`, `verifiedPurchase: true`, or another user's `userId`.
