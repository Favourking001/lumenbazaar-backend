# Issue #67: Base/USDC x402 Resource Indexing

## Status

✅ **Implementation Complete (MVP)**

We've added support for Base network (eip155:8453) with USDC, including:
- Network enum expansion to include `eip155:8453`
- EVM address validation (0x-prefixed Ethereum addresses)
- x402 v2 challenge verification service
- Configuration for Base/USDC asset support
- Comprehensive test coverage

## For Grey Ridge to Get Listed

### Step 1: Prepare Seller Account

Create a seller account with verified domain. Contact support or use:
```
POST /v1/sellers
{
  "displayName": "Grey Ridge Signals",
  "walletAddress": "<your-evm-address>",
  "domain": "api.greyridgesignals.ai"
}
```

Verify domain ownership via challenge-response at `/v1/sellers/:sellerId/verify-domain`.

### Step 2: Get API Key

```
POST /v1/sellers/:sellerId/api-keys
{
  "name": "grey-ridge-catalog",
  "scopes": ["seller:write"]
}
```

### Step 3: Submit Each Route

For each route (e.g., `/weather/{city}`), submit:

```bash
curl -X POST https://api.lumenbazaar.example/v1/sellers/:sellerId/catalog \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "metadataVersion": 1,
    "sellerId": "<sellerId>",
    "resource": {
      "type": "http",
      "name": "Weather Data",
      "description": "Real-time weather data for any city",
      "url": "https://api.greyridgesignals.ai",
      "routeTemplate": "/weather/{city}",
      "network": "eip155:8453",
      "payTo": "0x<your-ethereum-address>",
      "assetCode": "USDC",
      "assetIssuer": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "amount": "0.002",
      "inputSchema": {
        "type": "object",
        "properties": {
          "city": { "type": "string" }
        },
        "required": ["city"]
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "temperature": { "type": "number" },
          "humidity": { "type": "number" }
        }
      },
      "extensions": {}
    }
  }'
```

### Step 4: Verification

**Important**: Your API endpoint at `https://api.greyridgesignals.ai/weather/{city}` **must**:

1. Return **HTTP 402 Payment Required** (unauthenticated)
2. Include `PAYMENT-REQUIRED` header with x402 v2 challenge encoding:
   ```
   PAYMENT-REQUIRED: x402-v2 exact eip155:8453 USDC:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 0.002 payTo:0x<your-address>
   ```
3. Specify correct network, asset, amount, and payment recipient
4. Use HTTPS only
5. Have correct certificate (no self-signed)

**Why verification matters**: LumenBazaar will fetch your live 402 challenge to validate that:
- Your submitted payment terms match what your API actually returns
- The network, asset, and payTo address are consistent
- Your API is reachable and returns valid x402 challenges

### Step 5: Discover Your Resources

Once listed, your routes appear in discovery:

```bash
# Browse all Base/USDC resources
curl 'https://api.lumenbazaar.example/v1/discovery/resources?network=eip155:8453&asset=USDC'

# Search for your resources
curl 'https://api.lumenbazaar.example/v1/discovery/search?q=weather'
```

## Technical Details

### Supported Networks

- `stellar:testnet` - Stellar Testnet (payment in USDC on testnet)
- `stellar:pubnet` - Stellar Pubnet (payment in USDC on mainnet)
- `eip155:8453` - Base (Ethereum L2; payment in USDC on Base)

### Payment Terms

For Base/USDC:
- `network`: `eip155:8453`
- `assetCode`: `USDC`
- `assetIssuer`: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (official Base USDC)
- `payTo`: Your EVM address (0x...)
- `amount`: In standard 6-decimal format (e.g., 0.01 = 10,000 wei)

### x402 Challenge Format

Your endpoint must return (unauthenticated):

```
HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: x402-v2 exact eip155:8453 <scheme-details>

(optional response body)
```

LumenBazaar validates:
- Network matches your resource network claim
- Asset matches USDC on Base
- Amount matches your submission
- payTo address matches your wallet

## FAQ

**Q: Why does my endpoint need to return 402?**
A: It proves your API actually requires payment at that price point. We verify this before indexing.

**Q: Can I submit routes without verification?**
A: No. All Base/USDC routes are verified against live 402 challenges to prevent fraud.

**Q: What if my endpoint is unreachable?**
A: The route will be rejected. Ensure your API is public and accessible.

**Q: What if my payment terms don't match?**
A: Submission will fail validation. Update your endpoint and resubmit.

**Q: When will EVM payment settlement be supported?**
A: We're prioritizing Stellar settlement first. EVM settlement is on the roadmap.

---

**Next Steps**: Contact support to verify your implementation, or see `docs/api/discovery.md` for the full API reference.

