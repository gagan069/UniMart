package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.config.AuthSettings;
import com.unimart.dao.NotificationDao.NotificationsPage;
import com.unimart.marketplace.ListingValidator;
import com.unimart.marketplace.NotificationService;
import com.unimart.model.AuthSession;
import com.unimart.model.ListingQuery;
import com.unimart.model.NotificationRecord;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Authenticated HTTP handlers for persistent seller moderation notifications.
 */
public class NotificationHandlers {
  private final NotificationService notificationService;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;

  public NotificationHandlers(
      NotificationService notificationService,
      AuthGuard authGuard,
      AuthSettings authSettings
  ) {
    this.notificationService = Objects.requireNonNull(notificationService);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/notifications", this::handleListNotifications);
    router.register("POST", "/api/notifications/read-all", this::handleMarkAllAsRead);
    router.register("POST", "/api/notifications/{id}/read", this::handleMarkAsRead);
    router.register("GET", "/api/notifications/preferences", this::handleGetPreferences);
    router.register("PATCH", "/api/notifications/preferences", this::handlePatchPreferences);
  }

  private static final class PreferencesBody {
    Boolean priceDrops;
  }

  private void handleListNotifications(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    Map<String, String> query = ListingHandlers.parseQueryParams(exchange.getRequestURI().getRawQuery());

    int page = parsePositiveOrDefault(query.get("page"), ListingQuery.DEFAULT_PAGE, "page");
    String rawSize = query.containsKey("pageSize") ? query.get("pageSize") : query.get("limit");
    int pageSize = Math.min(
        parsePositiveOrDefault(rawSize, ListingQuery.DEFAULT_PAGE_SIZE, "pageSize"),
        ListingQuery.MAX_PAGE_SIZE
    );

    NotificationsPage result = notificationService.listNotifications(session.user(), page, pageSize);
    Map<String, Object> pagination = new LinkedHashMap<>();
    pagination.put("page", result.page());
    pagination.put("pageSize", result.pageSize());
    pagination.put("total", result.total());
    pagination.put("totalPages", result.totalPages());

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("items", result.items().stream().map(NotificationRecord::toMap).toList());
    body.put("unreadCount", result.unreadCount());
    body.put("pagination", pagination);
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleMarkAsRead(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long notificationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_NOTIFICATION_ID",
        "Notification ID must be a positive integer."
    );
    NotificationRecord updated = notificationService.markAsRead(notificationId, session.user());
    JsonUtil.sendJson(exchange, 200, Map.of("notification", updated.toMap()));
  }

  private void handleMarkAllAsRead(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    int updatedCount = notificationService.markAllAsRead(session.user());
    JsonUtil.sendJson(exchange, 200, Map.of("updatedCount", updatedCount));
  }

  private void handleGetPreferences(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    boolean priceDrops = notificationService.getPriceDropAlertsEnabled(session.user());
    JsonUtil.sendJson(exchange, 200, Map.of("preferences", Map.of("priceDrops", priceDrops)));
  }

  private void handlePatchPreferences(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    PreferencesBody body = JsonUtil.readJsonObject(exchange, PreferencesBody.class);
    if (body.priceDrops == null) {
      throw ApiException.badRequest("INVALID_PREFERENCE", "Field 'priceDrops' must be a boolean.");
    }
    boolean priceDrops = notificationService.updatePriceDropAlertsEnabled(session.user(), body.priceDrops);
    JsonUtil.sendJson(exchange, 200, Map.of("preferences", Map.of("priceDrops", priceDrops)));
  }

  private static int parsePositiveOrDefault(String raw, int fallback, String fieldName) {
    if (raw == null || raw.isBlank()) {
      return fallback;
    }
    try {
      int parsed = Integer.parseInt(raw.trim());
      if (parsed < 1) {
        throw ApiException.badRequest("INVALID_PAGINATION", fieldName + " must be at least 1.");
      }
      return parsed;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_PAGINATION", fieldName + " must be a positive integer.");
    }
  }
}
