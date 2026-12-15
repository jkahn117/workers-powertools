# Setting up Basin Pipelines for @workers-powertools/metrics

This guide creates the Basin Pipelines resources that `PipelinesBackend` writes to: an R2 bucket with Basin Catalog, a stream, a sink and a pipeline. Basin Pipelines was called Cloudflare Pipelines before Basin's general availability on 2026-10-01; resources created under the old name keep working.

The commands use the [`cf` CLI](https://developers.cloudflare.com/cf/) 1.1.0 or later, signed in with `cf auth login` or an API token in `CLOUDFLARE_API_TOKEN`. Also set `CLOUDFLARE_ACCOUNT_ID`: the sink and the Basin SQL query take the account ID as a value. `cf` has no interactive setup wizard for Basin Pipelines and no command for Basin SQL queries, so steps 2 to 5 create each resource in turn and step 7 calls the Basin SQL REST API.

Sources: [Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/), [manage streams](https://developers.cloudflare.com/basin-pipelines/streams/manage-streams/), [writing to streams](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/), [Basin Catalog sink](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2-data-catalog/), [manage pipelines](https://developers.cloudflare.com/basin-pipelines/pipelines/manage-pipelines/), [Basin SQL](https://developers.cloudflare.com/basin-sql/query-data/).

## Record shape

`PipelinesBackend` sends one record per data point:

```jsonc
{
  "namespace": "shop", // namespace option or POWERTOOLS_METRICS_NAMESPACE
  "service": "checkout", // service option or POWERTOOLS_SERVICE_NAME
  "metric_name": "orderPlaced",
  "metric_unit": "Count",
  "metric_value": 1,
  "timestamp": "2026-12-15T10:00:00.000Z", // when add() was called
  "correlation_id": "8f2a1c3b9d4e5f60-ORD", // the requestId; left out when there is none
  "dimensions": { "paymentMethod": "card", "region": "" }, // every declared dimension; left out when none are declared
}
```

The package's `schema.json` describes this record. The core fields are typed. `dimensions` is a `json` field, so adding a dimension to a metric does not change the stream's schema.

## 1. Create an API token

The sink writes to Basin Catalog with an R2 API token. In the dashboard, go to **R2 object storage**, select **Manage API tokens**, then **Create Account API token** with the **Admin Read & Write** permission. Note the token value. It also has Basin SQL read access, which step 7 uses.

## 2. Create an R2 bucket and enable Basin Catalog

```bash
cf r2 buckets create --name my-metrics
cf basin-catalog enable my-metrics
```

`cf basin-catalog get my-metrics` shows the catalog's status.

## 3. Create the stream

```bash
cp node_modules/@workers-powertools/metrics/schema.json ./metrics-schema.json

cf pipelines streams create \
  --name metrics_stream \
  --schema-fields "$(node -p 'JSON.stringify(require("./metrics-schema.json").fields)')" \
  --http-enabled false --http-authentication true \
  --worker-binding-enabled true
```

`--schema-fields` takes the `fields` array from `schema.json`. The stream accepts records only from the Worker binding; `cf` requires `--http-authentication` whenever an `--http-*` flag is set, and it has no effect while the HTTP endpoint is off. Note the stream ID in the output. A stream's schema cannot be changed after creation. A record that does not match the schema is accepted and then dropped during processing; the stream's user error metrics show why.

## 4. Create the sink

```bash
cf pipelines sinks create \
  --name metrics_sink \
  --type basin_catalog \
  --sink-config-account-id "$CLOUDFLARE_ACCOUNT_ID" \
  --sink-config-bucket my-metrics \
  --sink-config-namespace default \
  --sink-config-table-name metrics \
  --sink-config-token "$CATALOG_TOKEN" \
  --sink-config-rolling-policy-interval-seconds 60
```

`--type basin_catalog` writes Apache Iceberg tables to Basin Catalog, as Parquet with `zstd` compression by default. The older value `r2_data_catalog` is also accepted. A Basin Catalog sink rolls files every 300 seconds by default, and no more often than every 60. After creation you can change only a sink's credentials and, through the API, its rolling policy; to change anything else, delete the sink and create it again ([manage sinks](https://developers.cloudflare.com/basin-pipelines/sinks/manage-sinks/#limitations)).

## 5. Create the pipeline

Pass every record through unchanged:

```bash
cf pipelines create --name metrics_pipeline \
  --sql "INSERT INTO metrics_sink SELECT * FROM metrics_stream"
```

Or turn the declared dimensions into columns with the pipeline SQL function `json_get_str`, which returns an empty string for a missing key. List the dimensions your definitions declare:

```bash
cf pipelines create --name metrics_pipeline --sql "
INSERT INTO metrics_sink
SELECT
  namespace, service, metric_name, metric_unit, metric_value, timestamp, correlation_id,
  json_get_str(dimensions, 'paymentMethod') AS payment_method,
  json_get_str(dimensions, 'region') AS region
FROM metrics_stream"
```

A pipeline's SQL cannot be changed after creation. To change it, delete the pipeline with `cf pipelines delete <PIPELINE_ID>` and create it again. See the [JSON functions](https://developers.cloudflare.com/basin-pipelines/sql-reference/scalar-functions/json/).

## 6. Bind the stream to your Worker

```typescript
// cloudflare.config.ts, in worker.env
METRICS_STREAM: bindings.pipeline({ streamId: "<STREAM_ID>" }),
```

The value is the stream ID, not the pipeline name.

```typescript
const metrics = createMetrics({
  definitions,
  backend: new PipelinesBackend({ binding: env.METRICS_STREAM }),
  request,
  env,
});
// ...
ctx.waitUntil(metrics.flush());
```

To type the binding, pass a record type: with `bindings.pipeline<MetricRecord>({ streamId })`, `cf workers types` declares `env.METRICS_STREAM` as `Pipeline<MetricRecord>`, which `PipelinesBackend` accepts. Under `cf dev` the binding is a local stand-in: `send()` resolves and the records go nowhere, so check the stream only after `cf deploy`.

## 7. Query with Basin SQL

`cf` has no Basin SQL command, so call the [Basin SQL REST API](https://developers.cloudflare.com/basin-sql/query-data/#query-via-api) with the token from step 1. The URL names the bucket:

```bash
export WRANGLER_BASIN_SQL_AUTH_TOKEN=your-api-token

curl -X POST "https://api.sql.cloudflarestorage.com/api/v1/accounts/$CLOUDFLARE_ACCOUNT_ID/basin-sql/query/my-metrics" \
  -H "Authorization: Bearer $WRANGLER_BASIN_SQL_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  --data @- <<'EOF'
{"query": "SELECT payment_method, region, COUNT(*) AS data_points, SUM(metric_value) AS orders FROM default.metrics WHERE metric_name = 'orderPlaced' GROUP BY payment_method, region ORDER BY orders DESC"}
EOF
```

`WRANGLER_BASIN_SQL_AUTH_TOKEN` is the variable name Cloudflare's Basin SQL docs use; any name works for the `curl` call. This query reads the columns that the second pipeline in step 5 creates. Rows appear after the sink's roll interval. Basin Pipelines does not sample, so `COUNT(*)` and `SUM` are exact.

## Common problems

| Problem | Cause | Fix |
| --- | --- | --- |
| `Pipelines binding is undefined` warning | No `bindings.pipeline()` entry in `cloudflare.config.ts`, or the Worker was not redeployed | Add the binding with the stream ID and run `cf deploy` |
| Records sent, nothing in the table | Records do not match the stream schema, or the roll interval has not passed | Check the stream's user error metrics; wait for the roll interval |
| Need a new top-level column | A stream's schema cannot change | Keep dimensions in the `dimensions` JSON field, or create a new stream |
| Need different pipeline SQL | A pipeline's SQL cannot change | Delete and recreate the pipeline |
