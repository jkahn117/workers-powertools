/**
 * One business metric written to Analytics Engine with no library. The
 * dataset reads blobs and doubles by position, so this function is the one
 * place that decides their order.
 */
export function recordOrderPlaced(
  dataset: AnalyticsEngineDataset,
  order: { paymentMethod: string; currency: string; total: number },
): void {
  dataset.writeDataPoint({
    // The sampling key: the metric name, one value per metric.
    indexes: ["orderPlaced"],
    // blob1, blob2: add new dimensions at the end, so existing positions keep their meaning.
    blobs: [order.paymentMethod, order.currency],
    // double1. Count orders with SUM(_sample_interval).
    doubles: [order.total],
  });
}
