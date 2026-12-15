package com.unimart.model;

import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Genuine database-derived catalog moderation, report, and feedback summary counts aligned with {@code AdminSummaryStrip.jsx}.
 */
public record AdminSummaryRecord(
    long totalListings,
    long pendingListings,
    long approvedListings,
    long rejectedListings,
    long soldListings,
    long pendingEditsCount,
    long needsReviewCount,
    BigDecimal approvedListingsValue,
    long openReportsCount,
    long underReviewReportsCount,
    long totalOpenReportsCount,
    long unreviewedFeedbackCount
) {
  public AdminSummaryRecord(
      long totalListings,
      long pendingListings,
      long approvedListings,
      long rejectedListings,
      long soldListings,
      long pendingEditsCount,
      long needsReviewCount,
      BigDecimal approvedListingsValue
  ) {
    this(
        totalListings,
        pendingListings,
        approvedListings,
        rejectedListings,
        soldListings,
        pendingEditsCount,
        needsReviewCount,
        approvedListingsValue,
        0L,
        0L,
        0L,
        0L
    );
  }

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
    map.put("openReportsCount", openReportsCount);
    map.put("underReviewReportsCount", underReviewReportsCount);
    map.put("totalOpenReportsCount", totalOpenReportsCount);
    map.put("unreviewedFeedbackCount", unreviewedFeedbackCount);
    return map;
  }
}
