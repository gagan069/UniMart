package com.unimart.model;

import com.unimart.marketplace.ListingCatalog;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Staged content and photo proposal for an already approved/sold listing ({@code listing_pending_edits}).
 * Intentionally excludes live price fields so independent price updates remain authoritative.
 */
public record PendingEditRecord(
    long id,
    long listingId,
    int proposalVersion,
    int baseListingVersion,
    String title,
    String description,
    String categoryId,
    String subcategoryId,
    String condition,
    String meetupSpot,
    Boolean hasNotes,
    boolean photosChanged,
    String reviewStatus,
    String reviewReason,
    Long reviewedBy,
    Instant reviewedAt,
    Instant createdAt,
    Instant updatedAt,
    List<PendingEditPhotoRecord> photos
) {
  public PendingEditRecord withPhotos(List<PendingEditPhotoRecord> resolvedPhotos) {
    return new PendingEditRecord(
        id, listingId, proposalVersion, baseListingVersion,
        title, description, categoryId, subcategoryId, condition, meetupSpot, hasNotes,
        photosChanged, reviewStatus, reviewReason, reviewedBy, reviewedAt, createdAt, updatedAt,
        resolvedPhotos == null ? List.of() : List.copyOf(resolvedPhotos)
    );
  }

  public Map<String, Object> toResponseMap(ListingRecord liveListing) {
    String effCategoryId = categoryId != null ? categoryId : (liveListing != null ? liveListing.categoryId() : null);
    String effSubcategoryId = subcategoryId != null
        ? (subcategoryId.isEmpty() ? null : subcategoryId)
        : (categoryId != null ? null : (liveListing != null ? liveListing.subcategoryId() : null));

    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("listingId", listingId);
    map.put("proposalVersion", proposalVersion);
    map.put("baseListingVersion", baseListingVersion);
    map.put("reviewStatus", reviewStatus);
    map.put("title", title != null ? title : (liveListing != null ? liveListing.title() : null));
    map.put("description", description != null ? description : (liveListing != null ? liveListing.description() : null));
    map.put("category_id", effCategoryId);
    map.put("category", ListingCatalog.categoryNameOrDefault(effCategoryId));
    map.put("subcategory_id", effSubcategoryId);
    map.put("subcategory", ListingCatalog.subcategoryNameOrNull(effCategoryId, effSubcategoryId));
    String effCondition = condition != null ? condition : (liveListing != null ? liveListing.condition() : null);
    map.put("condition", effCondition);
    map.put("item_condition", effCondition);
    String effSpot = meetupSpot != null ? meetupSpot : (liveListing != null ? liveListing.meetupSpot() : null);
    map.put("meetupSpot", effSpot);
    map.put("meetup_spot", effSpot);
    map.put("notes", effSpot);
    boolean effHasNotes = hasNotes != null ? hasNotes : (liveListing != null && liveListing.hasNotes());
    map.put("hasNotes", effHasNotes);
    map.put("has_notes", effHasNotes);
    map.put("photosChanged", photosChanged);
    if (photosChanged && photos != null && !photos.isEmpty()) {
      map.put("photos", photos.stream().map(PendingEditPhotoRecord::privatePhotoUrl).toList());
      map.put("photoMeta", photos.stream().map(PendingEditPhotoRecord::toMap).toList());
    } else if (liveListing != null) {
      map.put("photos", liveListing.photos().stream().map(ListingPhotoRecord::publicPhotoUrl).toList());
      map.put("photoMeta", liveListing.photos().stream().map(ListingPhotoRecord::toPublicMap).toList());
    } else {
      map.put("photos", List.of());
      map.put("photoMeta", List.of());
    }
    map.put("reviewReason", reviewReason);
    map.put("reviewedAt", reviewedAt == null ? null : reviewedAt.toString());
    map.put("created_at", createdAt == null ? null : createdAt.toString());
    map.put("updated_at", updatedAt == null ? null : updatedAt.toString());
    return map;
  }
}
