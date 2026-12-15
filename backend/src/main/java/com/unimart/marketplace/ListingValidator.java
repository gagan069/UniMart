package com.unimart.marketplace;

import com.unimart.http.ApiException;
import com.unimart.model.ListingQuery;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Server-side validation and canonical normalization for UniMart listings and search queries.
 */
public final class ListingValidator {
  public static final int TITLE_MIN_LENGTH = 2;
  public static final int TITLE_MAX_LENGTH = 80;
  public static final int DESCRIPTION_MIN_LENGTH = 20;
  public static final int DESCRIPTION_MAX_LENGTH = 1000;
  public static final int MEETUP_MIN_LENGTH = 2;
  public static final int MEETUP_MAX_LENGTH = 100;
  public static final int MAX_SEARCH_QUERY_LENGTH = 120;
  public static final int MAX_SEARCH_TERMS = 8;

  public static final BigDecimal MIN_PRICE = new BigDecimal("1.00");
  public static final BigDecimal MAX_SELL_PRICE = new BigDecimal("100000.00");
  public static final BigDecimal MAX_ORIGINAL_PRICE = new BigDecimal("200000.00");

  private static final Pattern CONTAINS_LETTER = Pattern.compile(".*\\p{L}.*");
  private static final Pattern ALPHANUMERIC = Pattern.compile("[\\p{L}\\p{Nd}]");

  private ListingValidator() {}

  public record ValidatedListingInput(
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      String condition,
      BigDecimal price,
      BigDecimal originalPrice,
      String meetupSpot,
      boolean hasNotes
  ) {}

  public static String validateTitle(String rawTitle) {
    if (rawTitle == null || rawTitle.isBlank()) {
      throw ApiException.badRequest("INVALID_TITLE", "Listing title is required.");
    }
    String title = rawTitle.trim().replaceAll("\\s+", " ");
    if (title.length() < TITLE_MIN_LENGTH || title.length() > TITLE_MAX_LENGTH) {
      throw ApiException.badRequest(
          "INVALID_TITLE",
          "Listing title must be between " + TITLE_MIN_LENGTH + " and " + TITLE_MAX_LENGTH + " characters."
      );
    }
    long alnumCount = ALPHANUMERIC.matcher(title).results().count();
    if (alnumCount < 2 || !CONTAINS_LETTER.matcher(title).matches()) {
      throw ApiException.badRequest(
          "INVALID_TITLE",
          "Listing title must contain meaningful product text (at least one letter and two alphanumeric characters)."
      );
    }
    return title;
  }

  public static String validateDescription(String rawDescription) {
    if (rawDescription == null || rawDescription.isBlank()) {
      throw ApiException.badRequest("INVALID_DESCRIPTION", "Listing description is required.");
    }
    String description = rawDescription.trim();
    if (description.length() < DESCRIPTION_MIN_LENGTH || description.length() > DESCRIPTION_MAX_LENGTH) {
      throw ApiException.badRequest(
          "INVALID_DESCRIPTION",
          "Description must be between " + DESCRIPTION_MIN_LENGTH + " and " + DESCRIPTION_MAX_LENGTH + " characters."
      );
    }
    if (!CONTAINS_LETTER.matcher(description).matches()) {
      throw ApiException.badRequest("INVALID_DESCRIPTION", "Description must contain readable text.");
    }
    return description;
  }

  public static String validateCategoryId(String rawCategoryId) {
    if (rawCategoryId == null || rawCategoryId.isBlank()) {
      throw ApiException.badRequest("INVALID_CATEGORY", "Category is required.");
    }
    String normalized = rawCategoryId.trim().toLowerCase(Locale.ROOT);
    return ListingCatalog.findCategory(normalized)
        .map(ListingCatalog.CategorySpec::id)
        .orElseThrow(() -> ApiException.badRequest("INVALID_CATEGORY", "Unknown marketplace category."));
  }

  public static String validateSubcategoryId(String categoryId, String rawSubcategoryId) {
    if (rawSubcategoryId == null || rawSubcategoryId.isBlank()) {
      return null;
    }
    String normalized = rawSubcategoryId.trim().toLowerCase(Locale.ROOT);
    ListingCatalog.CategorySpec category = ListingCatalog.findCategory(categoryId)
        .orElseThrow(() -> ApiException.badRequest("INVALID_CATEGORY", "Unknown marketplace category."));
    if (!category.subcategoriesById().containsKey(normalized)) {
      throw ApiException.badRequest("INVALID_SUBCATEGORY", "Subcategory does not belong to selected category.");
    }
    return normalized;
  }

  public static String validateCondition(String rawCondition) {
    if (rawCondition == null || rawCondition.isBlank()) {
      throw ApiException.badRequest("INVALID_CONDITION", "Item condition is required.");
    }
    return ListingCatalog.normalizeCondition(rawCondition)
        .orElseThrow(() -> ApiException.badRequest("INVALID_CONDITION", "Unsupported item condition."));
  }

  public static BigDecimal parseMoney(Object rawValue, String fieldName, String errorCode) {
    if (rawValue == null) {
      return null;
    }
    BigDecimal parsed;
    try {
      if (rawValue instanceof Number num) {
        double d = num.doubleValue();
        if (!Double.isFinite(d)) {
          throw ApiException.badRequest(errorCode, fieldName + " must be a finite number.");
        }
        parsed = new BigDecimal(num.toString().trim());
      } else {
        String s = rawValue.toString().trim();
        if (s.isEmpty()) {
          return null;
        }
        if ("NaN".equalsIgnoreCase(s) || "Infinity".equalsIgnoreCase(s) || "-Infinity".equalsIgnoreCase(s)) {
          throw ApiException.badRequest(errorCode, fieldName + " must be a finite number.");
        }
        parsed = new BigDecimal(s);
      }
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest(errorCode, fieldName + " must be a valid numeric amount.");
    }

    BigDecimal stripped = parsed.stripTrailingZeros();
    if (stripped.scale() > 0) {
      throw ApiException.badRequest(errorCode, fieldName + " must be a whole rupee amount (fractional paise are not supported).");
    }
    return stripped.setScale(0);
  }

  public static BigDecimal validateSellPrice(Object rawPrice) {
    BigDecimal price = parseMoney(rawPrice, "Selling price", "INVALID_PRICE");
    if (price == null) {
      throw ApiException.badRequest("INVALID_PRICE", "Selling price is required.");
    }
    if (price.compareTo(MIN_PRICE) < 0 || price.compareTo(MAX_SELL_PRICE) > 0) {
      throw ApiException.badRequest(
          "INVALID_PRICE",
          "Selling price must be between ₹1 and ₹1,00,000."
      );
    }
    return price;
  }

  public static BigDecimal validateOriginalPrice(Object rawOriginalPrice, BigDecimal sellPrice) {
    BigDecimal original = parseMoney(rawOriginalPrice, "Original price", "INVALID_ORIGINAL_PRICE");
    if (original == null) {
      return null;
    }
    if (original.compareTo(BigDecimal.ZERO) <= 0 || original.compareTo(MAX_ORIGINAL_PRICE) > 0) {
      throw ApiException.badRequest(
          "INVALID_ORIGINAL_PRICE",
          "Original MRP must be greater than ₹0 and cannot exceed ₹2,00,000."
      );
    }
    if (original.compareTo(sellPrice) <= 0) {
      throw ApiException.badRequest(
          "INVALID_ORIGINAL_PRICE",
          "Original MRP must be greater than your selling price."
      );
    }
    return original;
  }

  public static String validateMeetupSpot(String rawMeetupSpot) {
    if (rawMeetupSpot == null || rawMeetupSpot.isBlank()) {
      throw ApiException.badRequest("INVALID_MEETUP_SPOT", "Meetup spot is required.");
    }
    String spot = rawMeetupSpot.trim().replaceAll("\\s+", " ");
    if (spot.length() < MEETUP_MIN_LENGTH || spot.length() > MEETUP_MAX_LENGTH) {
      throw ApiException.badRequest(
          "INVALID_MEETUP_SPOT",
          "Meetup spot must be between " + MEETUP_MIN_LENGTH + " and " + MEETUP_MAX_LENGTH + " characters."
      );
    }
    if (!CONTAINS_LETTER.matcher(spot).matches()) {
      throw ApiException.badRequest("INVALID_MEETUP_SPOT", "Meetup spot must contain valid location text.");
    }
    return spot;
  }

  public static ValidatedListingInput validateFullListingInput(
      String rawTitle,
      String rawDescription,
      String rawCategoryId,
      String rawSubcategoryId,
      String rawCondition,
      Object rawPrice,
      Object rawOriginalPrice,
      String rawMeetupSpot,
      Boolean hasNotes
  ) {
    String title = validateTitle(rawTitle);
    String description = validateDescription(rawDescription);
    String categoryId = validateCategoryId(rawCategoryId);
    String subcategoryId = validateSubcategoryId(categoryId, rawSubcategoryId);
    String condition = validateCondition(rawCondition);
    BigDecimal price = validateSellPrice(rawPrice);
    BigDecimal originalPrice = validateOriginalPrice(rawOriginalPrice, price);
    String meetupSpot = validateMeetupSpot(rawMeetupSpot);
    boolean effectiveHasNotes = "books-notes".equals(categoryId) && Boolean.TRUE.equals(hasNotes);
    return new ValidatedListingInput(
        title,
        description,
        categoryId,
        subcategoryId,
        condition,
        price,
        originalPrice,
        meetupSpot,
        effectiveHasNotes
    );
  }

  public static ListingQuery validateSearchQuery(Map<String, String> queryParams) {
    String rawQ = firstNonBlank(queryParams.get("q"), queryParams.get("search"));
    List<String> terms = List.of();
    if (rawQ != null) {
      String normalized = rawQ.trim().replaceAll("\\s+", " ");
      if (normalized.length() > MAX_SEARCH_QUERY_LENGTH) {
        normalized = normalized.substring(0, MAX_SEARCH_QUERY_LENGTH);
      }
      if (!normalized.isEmpty()) {
        terms = Arrays.stream(normalized.toLowerCase(Locale.ROOT).split(" "))
            .filter(s -> !s.isBlank())
            .distinct()
            .limit(MAX_SEARCH_TERMS)
            .toList();
      }
    }

    String rawCategory = firstNonBlank(queryParams.get("category"), queryParams.get("categoryId"), queryParams.get("category_id"));
    String categoryId = null;
    if (rawCategory != null && !"all".equalsIgnoreCase(rawCategory.trim())) {
      categoryId = validateCategoryId(rawCategory);
    }

    Set<String> normalizedSet = new LinkedHashSet<>();
    for (String aliasKey : List.of("condition", "conditions")) {
      String rawCondition = queryParams.get(aliasKey);
      if (rawCondition != null && !rawCondition.isBlank()) {
        for (String part : rawCondition.split(",")) {
          if (part.isBlank()) continue;
          normalizedSet.add(validateCondition(part));
        }
      }
    }
    List<String> conditions = normalizedSet.isEmpty() ? List.of() : new ArrayList<>(normalizedSet);

    BigDecimal minPrice = parseFilterPrice(queryParams.get("minPrice"), "minPrice");
    BigDecimal maxPrice = parseFilterPrice(queryParams.get("maxPrice"), "maxPrice");
    if (minPrice != null && maxPrice != null && minPrice.compareTo(maxPrice) > 0) {
      throw ApiException.badRequest("INVALID_PRICE_RANGE", "minPrice cannot exceed maxPrice.");
    }

    String meetupSpot = firstNonBlank(queryParams.get("meetupSpot"), queryParams.get("meetup_spot"));
    if (meetupSpot != null && meetupSpot.trim().length() > MEETUP_MAX_LENGTH) {
      throw ApiException.badRequest("INVALID_MEETUP_SPOT", "meetupSpot filter is too long.");
    }

    String sort = ListingCatalog.normalizeSort(queryParams.get("sort"))
        .orElseThrow(() -> ApiException.badRequest("INVALID_SORT", "Unsupported sort option."));

    int page = parsePositiveInt(queryParams.get("page"), ListingQuery.DEFAULT_PAGE, "page");
    int requestedPageSize = parsePositiveInt(
        firstNonBlank(queryParams.get("pageSize"), queryParams.get("limit")),
        ListingQuery.DEFAULT_PAGE_SIZE,
        "pageSize"
    );
    int pageSize = Math.min(requestedPageSize, ListingQuery.MAX_PAGE_SIZE);

    String rawSellerId = firstNonBlank(queryParams.get("sellerId"), queryParams.get("seller_id"));
    Long sellerId = null;
    if (rawSellerId != null) {
      sellerId = parsePositiveId(rawSellerId, "INVALID_SELLER_ID", "sellerId must be a positive integer.");
    }

    return new ListingQuery(
        terms,
        categoryId,
        conditions,
        minPrice,
        maxPrice,
        meetupSpot == null ? null : meetupSpot.trim(),
        sort,
        page,
        pageSize,
        sellerId
    );
  }

  public static long parsePositiveId(String rawId, String code, String message) {
    if (rawId == null || rawId.isBlank()) {
      throw ApiException.badRequest(code, message);
    }
    String trimmed = rawId.trim();
    if (!trimmed.matches("^[1-9][0-9]{0,18}$")) {
      throw ApiException.badRequest(code, message);
    }
    try {
      return Long.parseLong(trimmed);
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest(code, message);
    }
  }

  public static String validateModerationReason(String rawReason, String fieldLabel) {
    if (rawReason == null || rawReason.isBlank()) {
      throw ApiException.badRequest("INVALID_REASON", fieldLabel + " is required.");
    }
    String cleaned = rawReason.trim().replaceAll("\\s+", " ");
    if (cleaned.length() < 5 || cleaned.length() > 500) {
      throw ApiException.badRequest("INVALID_REASON", fieldLabel + " must be between 5 and 500 characters.");
    }
    if (!CONTAINS_LETTER.matcher(cleaned).matches()) {
      throw ApiException.badRequest("INVALID_REASON", fieldLabel + " must contain readable text.");
    }
    return cleaned;
  }

  private static BigDecimal parseFilterPrice(String raw, String paramName) {
    if (raw == null || raw.isBlank()) {
      return null;
    }
    BigDecimal value = parseMoney(raw, paramName, "INVALID_PRICE_FILTER");
    if (value.compareTo(BigDecimal.ZERO) < 0 || value.compareTo(MAX_ORIGINAL_PRICE) > 0) {
      throw ApiException.badRequest("INVALID_PRICE_FILTER", paramName + " is out of valid range.");
    }
    return value;
  }

  private static int parsePositiveInt(String raw, int defaultVal, String fieldName) {
    if (raw == null || raw.isBlank()) {
      return defaultVal;
    }
    try {
      int value = Integer.parseInt(raw.trim());
      if (value < 1) {
        throw ApiException.badRequest("INVALID_PAGINATION", fieldName + " must be at least 1.");
      }
      return value;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_PAGINATION", fieldName + " must be a valid positive integer.");
    }
  }

  private static String firstNonBlank(String... values) {
    for (String val : values) {
      if (val != null && !val.isBlank()) {
        return val;
      }
    }
    return null;
  }
}
