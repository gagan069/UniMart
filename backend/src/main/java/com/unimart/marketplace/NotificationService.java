package com.unimart.marketplace;

import com.unimart.dao.NotificationDao;
import com.unimart.dao.NotificationDao.NotificationsPage;
import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;
import com.unimart.model.NotificationRecord;

import java.sql.SQLException;
import java.util.Objects;

/**
 * Authenticated notification query, preference, and read-state service.
 */
public class NotificationService {
  private final NotificationDao notificationDao;

  public NotificationService(NotificationDao notificationDao) {
    this.notificationDao = Objects.requireNonNull(notificationDao);
  }

  public NotificationsPage listNotifications(AuthUser actor, int page, int pageSize) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return notificationDao.findByRecipient(actor.id(), actor.isAdmin(), page, pageSize);
    } catch (SQLException ex) {
      System.err.println("[NOTIFICATIONS] Query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Notifications are temporarily unavailable.");
    }
  }

  public NotificationRecord markAsRead(long notificationId, AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      NotificationRecord updated = notificationDao.markAsRead(notificationId, actor.id(), actor.isAdmin());
      if (updated == null) {
        throw new ApiException(404, "Not Found", "NOTIFICATION_NOT_FOUND", "Notification not found.");
      }
      return updated;
    } catch (SQLException ex) {
      System.err.println("[NOTIFICATIONS] Mark read failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Notifications are temporarily unavailable.");
    }
  }

  public int markAllAsRead(AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return notificationDao.markAllAsRead(actor.id());
    } catch (SQLException ex) {
      System.err.println("[NOTIFICATIONS] Mark all read failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Notifications are temporarily unavailable.");
    }
  }

  public boolean getPriceDropAlertsEnabled(AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return notificationDao.isPriceDropAlertsEnabled(actor.id());
    } catch (SQLException ex) {
      System.err.println("[NOTIFICATIONS] Pref read failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Notifications are temporarily unavailable.");
    }
  }

  public boolean updatePriceDropAlertsEnabled(AuthUser actor, boolean enabled) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return notificationDao.setPriceDropAlertsEnabled(actor.id(), enabled);
    } catch (SQLException ex) {
      System.err.println("[NOTIFICATIONS] Pref update failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Notifications are temporarily unavailable.");
    }
  }
}
