package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Persistent marketplace & administrative notification stored in {@code notifications}.
 */
public record NotificationRecord(
    long id,
    long recipientUserId,
    Long listingId,
    Long reportId,
    Long feedbackId,
    String category,
    String type,
    String title,
    String message,
    String metadataJson,
    String linkTo,
    String workspaceModeRequired,
    Instant createdAt,
    Instant readAt
) {
  public NotificationRecord(
      long id,
      long recipientUserId,
      Long listingId,
      String type,
      String title,
      String message,
      String metadataJson,
      Instant createdAt,
      Instant readAt
  ) {
    this(
        id,
        recipientUserId,
        listingId,
        null,
        null,
        type != null && type.startsWith("admin_") ? "admin_moderation" : "moderation",
        type,
        title,
        message,
        metadataJson,
        listingId != null && !"listing_removed".equals(type) ? "/listing/" + listingId : null,
        type != null && type.startsWith("admin_") ? "admin" : null,
        createdAt,
        readAt
    );
  }

  public Map<String, Object> toMap() {
    String effectiveCategory = category != null && !category.isBlank()
        ? category
        : (type != null && type.startsWith("admin_") ? "admin_moderation" : "moderation");
    String effectiveLink = linkTo != null
        ? linkTo
        : (listingId != null && !"listing_removed".equals(type) ? "/listing/" + listingId : null);
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("category", effectiveCategory);
    map.put("type", type);
    map.put("title", title);
    map.put("message", message);
    map.put("desc", message);
    map.put("listingId", listingId);
    map.put("reportId", reportId);
    map.put("feedbackId", feedbackId);
    map.put("linkTo", effectiveLink);
    map.put("workspaceModeRequired", workspaceModeRequired);
    map.put("read", readAt != null);
    map.put("read_at", readAt == null ? null : readAt.toString());
    map.put("createdAt", createdAt == null ? null : createdAt.toString());
    map.put("created_at", createdAt == null ? null : createdAt.toString());
    return map;
  }
}
