package com.unimart.model;

import com.unimart.marketplace.ListingCatalog;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Authoritative listing entity hydrated with seller display metadata, ordered photo metadata,
 * and optional private moderation/pending-edit metadata (never leaked on public buyer queries).
 */
public record ListingRecord(
    long id,
    long sellerId,
    String sellerName,
    String sellerDepartment,
    String title,
    String description,
    String categoryId,
    String subcategoryId,
    String condition,
    BigDecimal price,
    BigDecimal originalPrice,
    String meetupSpot,
    boolean hasNotes,
    String status,
    int version,
    Instant createdAt,
    Instant updatedAt,
    Instant deletedAt,
    Instant lastApprovedAt,
    String rejectionReason,
    String removalReason,
    List<ListingPhotoRecord> photos,
    PendingEditRecord pendingEdit,
    BigDecimal previousPublicPrice,
    Instant priceDroppedAt,
    int priceRevision,
    int viewCount,
    int wishlistCount,
    int enquiryCount,
    BigDecimal sellerRatingAvg,
    int sellerRatingCount
) {
  public ListingRecord(
      long id,
      long sellerId,
      String sellerName,
      String sellerDepartment,
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      String condition,
      BigDecimal price,
      BigDecimal originalPrice,
      String meetupSpot,
      boolean hasNotes,
      String status,
      int version,
      Instant createdAt,
      Instant updatedAt,
      Instant deletedAt,
      Instant lastApprovedAt,
      String rejectionReason,
      String removalReason,
      List<ListingPhotoRecord> photos,
      PendingEditRecord pendingEdit
  ) {
    this(
        id, sellerId, sellerName, sellerDepartment, title, description,
        categoryId, subcategoryId, condition, price, originalPrice, meetupSpot,
        hasNotes, status, version, createdAt, updatedAt, deletedAt,
        lastApprovedAt, rejectionReason, removalReason, photos, pendingEdit,
        null, null, 0, 0, 0, 0, BigDecimal.ZERO, 0
    );
  }

  public ListingRecord withPhotos(List<ListingPhotoRecord> resolvedPhotos) {
    return new ListingRecord(
        id,
        sellerId,
        sellerName,
        sellerDepartment,
        title,
        description,
        categoryId,
        subcategoryId,
        condition,
        price,
        originalPrice,
        meetupSpot,
        hasNotes,
        status,
        version,
        createdAt,
        updatedAt,
        deletedAt,
        lastApprovedAt,
        rejectionReason,
        removalReason,
        resolvedPhotos == null ? List.of() : List.copyOf(resolvedPhotos),
        pendingEdit,
        previousPublicPrice,
        priceDroppedAt,
        priceRevision,
        viewCount,
        wishlistCount,
        enquiryCount,
        sellerRatingAvg,
        sellerRatingCount
    );
  }

  public ListingRecord withPendingEdit(PendingEditRecord resolvedPendingEdit) {
    return new ListingRecord(
        id,
        sellerId,
        sellerName,
        sellerDepartment,
        title,
        description,
        categoryId,
        subcategoryId,
        condition,
        price,
        originalPrice,
        meetupSpot,
        hasNotes,
        status,
        version,
        createdAt,
        updatedAt,
        deletedAt,
        lastApprovedAt,
        rejectionReason,
        removalReason,
        photos,
        resolvedPendingEdit,
        previousPublicPrice,
        priceDroppedAt,
        priceRevision,
        viewCount,
        wishlistCount,
        enquiryCount,
        sellerRatingAvg,
        sellerRatingCount
    );
  }

  public Map<String, Object> toResponseMap(boolean includePrivateFields) {
    List<ListingPhotoRecord> ordered = photos == null ? List.of() : photos;
    List<String> photoUrls = new ArrayList<>(ordered.size());
    List<Map<String, Object>> photoMeta = new ArrayList<>(ordered.size());
    for (ListingPhotoRecord photo : ordered) {
      photoUrls.add(photo.publicPhotoUrl());
      photoMeta.add(photo.toPublicMap());
    }

    String safeSellerName = (sellerName == null || sellerName.isBlank()) ? "Campus Member" : sellerName;
    String sellerDisplay = (sellerDepartment != null && !sellerDepartment.isBlank())
        ? safeSellerName + " (" + sellerDepartment + ")"
        : safeSellerName;

    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("seller_id", sellerId);
    map.put("seller", sellerDisplay);
    map.put("seller_name", safeSellerName);
    map.put("seller_department", sellerDepartment);
    map.put("title", title);
    map.put("description", description);
    map.put("category_id", categoryId);
    map.put("category", ListingCatalog.categoryNameOrDefault(categoryId));
    map.put("subcategory_id", subcategoryId);
    map.put("subcategory", ListingCatalog.subcategoryNameOrNull(categoryId, subcategoryId));
    map.put("condition", condition);
    map.put("item_condition", condition);
    map.put("price", price);
    map.put("origPrice", originalPrice);
    map.put("original_price", originalPrice);
    map.put("meetupSpot", meetupSpot);
    map.put("meetup_spot", meetupSpot);
    map.put("notes", meetupSpot);
    map.put("hasNotes", hasNotes);
    map.put("has_notes", hasNotes);
    map.put("status", status);
    map.put("version", version);
    map.put("image", ordered.isEmpty() ? null : ordered.get(0).publicPhotoUrl());
    map.put("thumb", ordered.isEmpty() ? null : ordered.get(0).publicThumbnailUrl());
    map.put("photos", photoUrls);
    map.put("photoMeta", photoMeta);
    map.put("created_at", createdAt == null ? null : createdAt.toString());
    map.put("updated_at", updatedAt == null ? null : updatedAt.toString());
    map.put("previousPublicPrice", previousPublicPrice);
    map.put("previous_public_price", previousPublicPrice);
    map.put("priceDroppedAt", priceDroppedAt == null ? null : priceDroppedAt.toString());
    map.put("price_dropped_at", priceDroppedAt == null ? null : priceDroppedAt.toString());
    map.put("priceRevision", priceRevision);
    map.put("price_revision", priceRevision);
    map.put("viewCount", viewCount);
    map.put("view_count", viewCount);
    map.put("wishlistCount", wishlistCount);
    map.put("wishlist_count", wishlistCount);
    map.put("enquiryCount", enquiryCount);
    map.put("enquiry_count", enquiryCount);
    Map<String, Object> sellerSummary = new LinkedHashMap<>();
    sellerSummary.put("ratingAvg", sellerRatingAvg == null ? 0.0 : sellerRatingAvg.doubleValue());
    sellerSummary.put("ratingCount", sellerRatingCount);
    map.put("sellerSummary", sellerSummary);
    if (includePrivateFields) {
      map.put("deleted_at", deletedAt == null ? null : deletedAt.toString());
      map.put("last_approved_at", lastApprovedAt == null ? null : lastApprovedAt.toString());
      map.put("rejection_reason", rejectionReason);
      map.put("removal_reason", removalReason);
      boolean hasPending = pendingEdit != null && "pending".equals(pendingEdit.reviewStatus());
      map.put("hasPendingEdit", hasPending);
      map.put("pendingEdit", hasPending ? pendingEdit.toResponseMap(this) : null);
      map.put("pendingEditCreatedAt", hasPending && pendingEdit.createdAt() != null ? pendingEdit.createdAt().toString() : null);
      map.put("proposalVersion", hasPending ? pendingEdit.proposalVersion() : null);
    }
    return map;
  }
}
