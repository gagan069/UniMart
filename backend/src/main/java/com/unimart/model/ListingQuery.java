package com.unimart.model;

import java.math.BigDecimal;
import java.util.List;

/**
 * Validated search, filter, sort, and pagination parameters for public listing queries.
 */
public record ListingQuery(
    List<String> searchTerms,
    String categoryId,
    List<String> conditions,
    BigDecimal minPrice,
    BigDecimal maxPrice,
    String meetupSpot,
    String sort,
    int page,
    int pageSize,
    Long sellerId
) {
  public static final int DEFAULT_PAGE = 1;
  public static final int DEFAULT_PAGE_SIZE = 20;
  public static final int MAX_PAGE_SIZE = 50;

  public ListingQuery(
      List<String> searchTerms,
      String categoryId,
      List<String> conditions,
      BigDecimal minPrice,
      BigDecimal maxPrice,
      String meetupSpot,
      String sort,
      int page,
      int pageSize
  ) {
    this(searchTerms, categoryId, conditions, minPrice, maxPrice, meetupSpot, sort, page, pageSize, null);
  }

  public int offset() {
    return (page - 1) * pageSize;
  }
}
