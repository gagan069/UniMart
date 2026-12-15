package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Persistent seller moderation notification stored in {@code notifications}.
 */
public record NotificationRecord(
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
  public Map<String, Object> toMap() {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("type", type);
    map.put("title", title);
    map.put("message", message);
    map.put("desc", message);
    map.put("listingId", listingId);
    map.put("linkTo", listingId != null && !"listing_removed".equals(type) ? "/listing/" + listingId : null);
    map.put("read", readAt != null);
    map.put("read_at", readAt == null ? null : readAt.toString());
    map.put("createdAt", createdAt == null ? null : createdAt.toString());
    map.put("created_at", createdAt == null ? null : createdAt.toString());
    return map;
  }
}
