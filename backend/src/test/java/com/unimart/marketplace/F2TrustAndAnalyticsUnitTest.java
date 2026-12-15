package com.unimart.marketplace;

import com.unimart.dao.TrustDao;
import com.unimart.http.ApiException;
import com.unimart.model.AdminSummaryRecord;
import com.unimart.model.ListingQuery;
import com.unimart.model.ListingRecord;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class F2TrustAndAnalyticsUnitTest {

  @Test
  void computeFilterHashIsDeterministicAndFixedWidth() {
    String h1 = TrustDao.computeFilterHash("{\"q\":\"calc\",\"categoryId\":\"Books & Notes\"}");
    String h2 = TrustDao.computeFilterHash("{\"q\":\"calc\",\"categoryId\":\"Books & Notes\"}");
    String h3 = TrustDao.computeFilterHash("{\"q\":\"arduino\",\"categoryId\":\"Electronics\"}");
    assertEquals(h1, h2);
    assertEquals(24, h1.length());
    assertTrue(h1.matches("^[0-9a-f]{24}$"));
    assertNotEquals(h1, h3);
  }

  @Test
  void listingValidatorParsesAndRejectsSellerIdSafely() {
    ListingQuery ok = ListingValidator.validateSearchQuery(Map.of("sellerId", "42", "sort", "newest"));
    assertEquals(42L, ok.sellerId());

    ListingQuery alias = ListingValidator.validateSearchQuery(Map.of("seller_id", "108"));
    assertEquals(108L, alias.sellerId());

    assertThrows(ApiException.class, () -> ListingValidator.validateSearchQuery(Map.of("sellerId", "abc")));
    assertThrows(ApiException.class, () -> ListingValidator.validateSearchQuery(Map.of("sellerId", "0")));
  }

  @Test
  void adminSummaryAndListingRecordExposeF2ContractFields() {
    AdminSummaryRecord summary = new AdminSummaryRecord(
        10, 2, 6, 1, 1, 3, 5, BigDecimal.valueOf(4500),
        4, 2, 6, 7
    );
    Map<String, Object> summaryMap = summary.toMap();
    assertEquals(4L, summaryMap.get("openReportsCount"));
    assertEquals(2L, summaryMap.get("underReviewReportsCount"));
    assertEquals(6L, summaryMap.get("totalOpenReportsCount"));
    assertEquals(7L, summaryMap.get("unreviewedFeedbackCount"));

    ListingRecord rec = new ListingRecord(
        99L, 7L, "Test Seller", "CSE", "Graphing Calculator", "Good condition calculator",
        "electronics", null, "Good", BigDecimal.valueOf(700), BigDecimal.valueOf(1200),
        "Turing Block", false, "approved", 2, Instant.now(), Instant.now(), null, Instant.now(),
        null, null, List.of(), null,
        BigDecimal.valueOf(850), Instant.now(), 1, 18, 4, 2, BigDecimal.valueOf(4.75), 4
    );
    Map<String, Object> dto = rec.toResponseMap(false);
    assertEquals(18, dto.get("viewCount"));
    assertEquals(4, dto.get("wishlistCount"));
    assertEquals(2, dto.get("enquiryCount"));
    assertEquals(1, dto.get("priceRevision"));
    assertEquals(BigDecimal.valueOf(850), dto.get("previousPublicPrice"));
    @SuppressWarnings("unchecked")
    Map<String, Object> sellerSummary = (Map<String, Object>) dto.get("sellerSummary");
    assertNotNull(sellerSummary);
    assertEquals(4.75, (Double) sellerSummary.get("ratingAvg"), 0.001);
    assertEquals(4, sellerSummary.get("ratingCount"));
  }

  @Test
  void allowlistsContainExpectedF2TrustCategories() {
    assertTrue(TrustDao.LISTING_REPORT_REASONS.contains("suspected_scam"));
    assertTrue(TrustDao.SELLER_REPORT_REASONS.contains("harassment"));
    assertTrue(TrustDao.FEEDBACK_CATEGORIES.contains("bug_report"));
    assertTrue(TrustDao.FEEDBACK_STATUSES.contains("reviewed"));
  }
}
