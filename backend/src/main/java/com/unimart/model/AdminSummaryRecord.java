package com.unimart.model;

import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Genuine database-derived catalog moderation summary counts aligned with {@code AdminSummaryStrip.jsx}.
 */
public record AdminSummaryRecord(
    long totalListings,
    long pendingListings,
    long approvedListings,
    long rejectedListings,
    long soldListings,
    long pendingEditsCount,
    long needsReviewCount,
    BigDecimal approvedListingsValue
) {
  public Map<String, Object> toMap() {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("totalListings", totalListings);
    map.put("pendingListings", pendingListings);
    map.put("approvedListings", approvedListings);
    map.put("rejectedListings", rejectedListings);
    map.put("soldListings", soldListings);
    map.put("pendingEditsCount", pendingEditsCount);
    map.put("needsReviewCount", needsReviewCount);
    map.put("approvedListingsValue", approvedListingsValue == null ? BigDecimal.ZERO : approvedListingsValue);
    return map;
  }
}
