package com.unimart.marketplace;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Canonical UniMart marketplace taxonomy and sort allowlists matching the frontend contract.
 */
public final class ListingCatalog {
  public record CategorySpec(
      String id,
      String name,
      Map<String, String> subcategoriesById
  ) {}

  private static final Map<String, CategorySpec> CATEGORIES;
  private static final Map<String, String> CONDITION_BY_LOWER;
  private static final Map<String, String> SORT_CANONICAL;

  public static final Set<String> ALLOWED_STATUSES = Set.of("pending", "approved", "rejected", "sold");

  static {
    Map<String, CategorySpec> cats = new LinkedHashMap<>();
    register(cats, "books-notes", "Books & Notes", Map.of(
        "engineering-textbooks", "Engineering textbooks",
        "other-course-textbooks", "Other course textbooks",
        "handwritten-notes", "Handwritten notes",
        "previous-year-papers", "Previous-year papers",
        "competitive-exam-prep", "Competitive exam prep",
        "novels-general-reading", "Novels & general reading"
    ));
    register(cats, "electronics-gadgets", "Electronics & Gadgets", Map.of(
        "laptops", "Laptops",
        "phones-tablets", "Phones & tablets",
        "audio-earphones-speakers", "Audio (earphones, speakers)",
        "chargers-cables", "Chargers & cables",
        "keyboards-mice", "Keyboards & mice",
        "storage-pendrives-hdds", "Storage (pendrives, HDDs)"
    ));
    register(cats, "lab-engineering-gear", "Lab & Engineering Gear", Map.of(
        "scientific-calculators", "Scientific calculators",
        "drafters-drawing-kits", "Drafters & drawing kits",
        "lab-coats-safety-gear", "Lab coats & safety gear",
        "arduino-robotics-kits", "Arduino / robotics kits",
        "tools-instruments", "Tools & instruments",
        "machine-lab-parts", "Machine & lab parts"
    ));
    register(cats, "stationery-supplies", "Stationery & Supplies", Map.of(
        "notebooks-registers", "Notebooks & registers",
        "art-supplies", "Art supplies",
        "project-model-material", "Project & model material",
        "files-folders", "Files & folders",
        "pens-writing", "Pens & writing"
    ));
    register(cats, "hostel-room-essentials", "Hostel & Room Essentials", Map.of(
        "kitchen-kettle-induction", "Kitchen (kettle, induction)",
        "cooling-heating", "Cooling & heating",
        "bedding-mattress", "Bedding & mattress",
        "study-lamp-electricals", "Study lamp & electricals",
        "storage-organisers", "Storage & organisers",
        "bathroom-laundry", "Bathroom & laundry"
    ));
    register(cats, "fashion-accessories", "Fashion & Accessories", Map.of(
        "mens-clothing", "Men’s clothing",
        "womens-clothing", "Women’s clothing",
        "shoes", "Shoes",
        "bags-backpacks", "Bags & backpacks",
        "watches-jewellery", "Watches & jewellery",
        "college-merch-hoodies", "College merch & hoodies"
    ));
    register(cats, "perfumes-grooming", "Perfumes & Grooming", Map.of(
        "perfumes-deos", "Perfumes & deos",
        "attars", "Attars",
        "grooming-kits", "Grooming kits",
        "skincare", "Skincare"
    ));
    register(cats, "handmade-art", "Handmade & Art", Map.of(
        "crochet-knitting", "Crochet & knitting",
        "paintings-sketches", "Paintings & sketches",
        "custom-gifts", "Custom gifts",
        "handmade-jewellery", "Handmade jewellery",
        "decor", "Decor"
    ));
    register(cats, "sports-fitness-cycles", "Sports, Fitness & Cycles", Map.of(
        "cricket", "Cricket",
        "racket-sports", "Racket sports",
        "football-basketball", "Football & basketball",
        "gym-fitness", "Gym & fitness",
        "yoga", "Yoga",
        "bicycles-accessories", "Bicycles & accessories"
    ));
    register(cats, "other", "Other", Map.of());
    CATEGORIES = Collections.unmodifiableMap(cats);

    Map<String, String> conds = new LinkedHashMap<>();
    for (String c : List.of("Brand New", "Like New", "Good", "Fair", "For Parts / Not Working")) {
      conds.put(c.toLowerCase(Locale.ROOT), c);
    }
    CONDITION_BY_LOWER = Collections.unmodifiableMap(conds);

    Map<String, String> sorts = new LinkedHashMap<>();
    sorts.put("default", "default");
    sorts.put("newest", "newest");
    sorts.put("price-asc", "price_asc");
    sorts.put("price_asc", "price_asc");
    sorts.put("price-desc", "price_desc");
    sorts.put("price_desc", "price_desc");
    sorts.put("savings-desc", "savings_desc");
    sorts.put("savings_desc", "savings_desc");
    SORT_CANONICAL = Collections.unmodifiableMap(sorts);
  }

  private static void register(
      Map<String, CategorySpec> map,
      String id,
      String name,
      Map<String, String> subcats
  ) {
    map.put(id, new CategorySpec(id, name, Collections.unmodifiableMap(new LinkedHashMap<>(subcats))));
  }

  private ListingCatalog() {}

  public static Optional<CategorySpec> findCategory(String categoryId) {
    if (categoryId == null) return Optional.empty();
    return Optional.ofNullable(CATEGORIES.get(categoryId.trim().toLowerCase(Locale.ROOT)));
  }

  public static String categoryNameOrDefault(String categoryId) {
    return findCategory(categoryId).map(CategorySpec::name).orElse("Other");
  }

  public static String subcategoryNameOrNull(String categoryId, String subcategoryId) {
    if (subcategoryId == null || subcategoryId.isBlank()) return null;
    return findCategory(categoryId)
        .map(cat -> cat.subcategoriesById().get(subcategoryId.trim().toLowerCase(Locale.ROOT)))
        .orElse(null);
  }

  public static Optional<String> normalizeCondition(String rawCondition) {
    if (rawCondition == null) return Optional.empty();
    String key = rawCondition.trim().replaceAll("\\s+", " ").toLowerCase(Locale.ROOT);
    return Optional.ofNullable(CONDITION_BY_LOWER.get(key));
  }

  public static Optional<String> normalizeSort(String rawSort) {
    if (rawSort == null || rawSort.isBlank()) {
      return Optional.of("default");
    }
    return Optional.ofNullable(SORT_CANONICAL.get(rawSort.trim().toLowerCase(Locale.ROOT)));
  }

  public static Map<String, CategorySpec> allCategories() {
    return CATEGORIES;
  }
}
