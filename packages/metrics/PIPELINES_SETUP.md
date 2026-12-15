# Setting up Basin Pipelines for @workers-powertools/metrics

This guide creates the Basin Pipelines resources that `PipelinesBackend` writes to: an R2 bucket with Basin Catalog, a stream, a sink and a pipeline. Basin Pipelines was called Cloudflare Pipelines before Basin's general availability on 2026-10-01; resources created under the old name keep working.

The commands are `wrangler basin ...`, which needs a recent Wrangler. Wrangler 4.173.1 has them; 4.87.0 does not, and names the same commands `wrangler pipelines ...` and `wrangler r2 bucket catalog ...`.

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
npx wrangler r2 bucket create my-metrics
npx wrangler basin catalog enable my-metrics
```

`wrangler basin catalog get my-metrics` prints the warehouse name, which queries need.

## 3. Create the stream

```bash
cp node_modules/@workers-powertools/metrics/schema.json ./metrics-schema.json

npx wrangler basin pipelines streams create metrics_stream \
  --schema-file metrics-schema.json \
  --http-enabled false
```

Note the stream ID in the output. A stream's schema cannot be changed after creation. A record that does not match the schema is accepted and then dropped during processing; the stream's user error metrics show why.

## 4. Create the sink

```bash
npx wrangler basin pipelines sinks create metrics_sink \
  --type r2-data-catalog \
  --bucket my-metrics \
  --namespace default \
  --table metrics \
  --catalog-token "$CATALOG_TOKEN" \
  --roll-interval 60
```

`--type r2-data-catalog` writes Apache Iceberg tables to Basin Catalog. Parquet with `zstd` compression is the default. A Basin Catalog sink rolls files every 300 seconds by default, and no more often than every 60. After creation you can change only a sink's credentials and, through the API, its rolling policy; to change anything else, delete the sink and create it again ([manage sinks](https://developers.cloudflare.com/basin-pipelines/sinks/manage-sinks/#limitations)).

## 5. Create the pipeline

Pass every record through unchanged:

```bash
npx wrangler basin pipelines create metrics_pipeline \
  --sql "INSERT INTO metrics_sink SELECT * FROM metrics_stream"
```

Or turn the declared dimensions into columns with the pipeline SQL function `json_get_str`, which returns an empty string for a missing key. List the dimensions your definitions declare:

```bash
npx wrangler basin pipelines create metrics_pipeline --sql "
INSERT INTO metrics_sink
SELECT
  namespace, service, metric_name, metric_unit, metric_value, timestamp, correlation_id,
  json_get_str(dimensions, 'paymentMethod') AS payment_method,
  json_get_str(dimensions, 'region') AS region
FROM metrics_stream"
```

A pipeline's SQL cannot be changed after creation. To change it, delete the pipeline with `wrangler basin pipelines delete <PIPELINE_ID>` and create it again. See the [JSON functions](https://developers.cloudflare.com/basin-pipelines/sql-reference/scalar-functions/json/).

`wrangler basin pipelines setup` runs steps 2 to 5 as an interactive wizard. It creates the bucket and enables Basin Catalog if needed.

## 6. Bind the stream to your Worker

```jsonc
// wrangler.jsonc
{
  "pipelines": [{ "binding": "METRICS_STREAM", "stream": "<STREAM_ID>" }],
}
```

`stream` replaced the older `pipeline` key, which still works with a deprecation warning. The value is the stream ID, not the pipeline name.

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

`wrangler types` generates a typed `Pipeline<...>` binding from the stream's schema; it works with `PipelinesBackend`.

## 7. Query with Basin SQL

```bash
export WRANGLER_BASIN_SQL_AUTH_TOKEN=your-api-token

npx wrangler basin sql query YOUR_WAREHOUSE "
  SELECT payment_method, region, COUNT(*) AS data_points, SUM(metric_value) AS orders
  FROM default.metrics
  WHERE metric_name = 'orderPlaced'
  GROUP BY payment_method, region
  ORDER BY orders DESC"
```

This query reads the columns that the second pipeline in step 5 creates. Rows appear after the sink's roll interval. Basin Pipelines does not sample, so `COUNT(*)` and `SUM` are exact.

## Common problems

| Problem | Cause | Fix |
| --- | --- | --- |
| `Pipelines binding is undefined` warning | No `pipelines` binding, or the Worker was not redeployed | Add the binding with the stream ID and deploy |
| Records sent, nothing in the table | Records do not match the stream schema, or the roll interval has not passed | Check the stream's user error metrics; wait for the roll interval |
| Need a new top-level column | A stream's schema cannot change | Keep dimensions in the `dimensions` JSON field, or create a new stream |
| Need different pipeline SQL | A pipeline's SQL cannot change | Delete and recreate the pipeline |
