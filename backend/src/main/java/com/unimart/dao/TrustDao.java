package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.http.ApiException;
import com.unimart.http.JsonUtil;
import com.unimart.marketplace.ListingValidator;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Connection;
import java.sql.Date;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * JDBC DAO for F2 marketplace trust, reports, website feedback, seller ratings/reviews,
 * account-scoped saved searches, seller storefront queries, and 6h-deduplicated analytics.
 * Compatible with MySQL 8.0+ and MariaDB.
 */
public class TrustDao {

  public static final Set<String> LISTING_REPORT_REASONS = Set.of(
      "misleading_info", "incorrect_condition", "suspected_scam",
      "prohibited_item", "duplicate_spam", "other"
  );
  public static final Set<String> SELLER_REPORT_REASONS = Set.of(
      "suspected_fraud", "harassment", "misleading_identity",
      "repeated_spam", "unsafe_conduct", "other"
  );
  public static final Set<String> REPORT_STATUSES = Set.of("open", "under_review", "resolved", "dismissed");

  public static final Set<String> FEEDBACK_CATEGORIES = Set.of(
      "feature_suggestion", "bug_report", "design_usability", "performance_issue", "general"
  );
  public static final Set<String> FEEDBACK_STATUSES = Set.of("new", "reviewed", "resolved", "archived");

  public static final int MAX_SAVED_SEARCHES_PER_USER = 20;
  private static final long VIEW_DEDUP_WINDOW_MS = 6L * 60L * 60L * 1000L;

  private final DatabaseManager dbManager;

  public TrustDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  // ── 1. Reports ─────────────────────────────────────────────────────────────

  public Map<String, Object> createReport(
      AuthUser reporter,
      String type,
      Long targetListingId,
      Long targetSellerIdInput,
      Long conversationId,
      String reasonCategory,
      String explanation
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        long resolvedSellerId;
        String targetTitle = null;
        if ("listing".equals(type)) {
          if (targetListingId == null || targetListingId < 1) {
            throw ApiException.badRequest("INVALID_LISTING_ID", "Target listing ID is required.");
          }
          String lSql = "SELECT id, seller_id, title, status, deleted_at FROM listings WHERE id = ? LIMIT 1";
          try (PreparedStatement stmt = conn.prepareStatement(lSql)) {
            stmt.setLong(1, targetListingId);
            try (ResultSet rs = stmt.executeQuery()) {
              if (!rs.next() || rs.getTimestamp("deleted_at") != null) {
                throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
              }
              resolvedSellerId = rs.getLong("seller_id");
              targetTitle = rs.getString("title");
            }
          }
        } else {
          if (targetSellerIdInput == null || targetSellerIdInput < 1) {
            throw ApiException.badRequest("INVALID_SELLER_ID", "Target seller ID is required.");
          }
          resolvedSellerId = targetSellerIdInput;
        }

        if (resolvedSellerId == reporter.id()) {
          throw ApiException.badRequest("SELF_REPORT_FORBIDDEN", "You cannot report your own listing or account.");
        }

        String targetSellerName = loadUserDisplayName(conn, resolvedSellerId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "SELLER_NOT_FOUND", "Target seller not found."));

        // Duplicate active report guard
        String dupSql = "listing".equals(type)
            ? """
              SELECT id FROM reports
              WHERE reporter_user_id = ? AND type = 'listing' AND target_listing_id = ?
                AND status IN ('open', 'under_review')
              LIMIT 1 FOR UPDATE
              """
            : """
              SELECT id FROM reports
              WHERE reporter_user_id = ? AND type = 'seller' AND target_seller_id = ?
                AND status IN ('open', 'under_review')
              LIMIT 1 FOR UPDATE
              """;
        try (PreparedStatement dupStmt = conn.prepareStatement(dupSql)) {
          dupStmt.setLong(1, reporter.id());
          dupStmt.setLong(2, "listing".equals(type) ? targetListingId : resolvedSellerId);
          try (ResultSet rs = dupStmt.executeQuery()) {
            if (rs.next()) {
              throw ApiException.conflict(
                  "DUPLICATE_REPORT_PENDING",
                  "You already have an active report under review for this target."
              );
            }
          }
        }

        String insSql = """
            INSERT INTO reports (
              type, reporter_user_id, target_listing_id, target_seller_id,
              conversation_id, reason_category, explanation, status, version
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 1)
            """;
        long reportId;
        try (PreparedStatement stmt = conn.prepareStatement(insSql, Statement.RETURN_GENERATED_KEYS)) {
          stmt.setString(1, type);
          stmt.setLong(2, reporter.id());
          if (targetListingId == null) {
            stmt.setNull(3, Types.BIGINT);
          } else {
            stmt.setLong(3, targetListingId);
          }
          stmt.setLong(4, resolvedSellerId);
          if (conversationId == null) {
            stmt.setNull(5, Types.BIGINT);
          } else {
            stmt.setLong(5, conversationId);
          }
          stmt.setString(6, reasonCategory);
          stmt.setString(7, explanation);
          stmt.executeUpdate();
          try (ResultSet keys = stmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new SQLException("Failed to obtain report ID.");
            }
            reportId = keys.getLong(1);
          }
        }

        String adminMsg = "listing".equals(type)
            ? reporter.name() + " reported listing \"" + targetTitle + "\" (" + reasonCategory.replace('_', ' ') + ")."
            : reporter.name() + " reported seller " + targetSellerName + " (" + reasonCategory.replace('_', ' ') + ").";
        NotificationDao.notifyActiveAdminsWithinTransaction(
            conn,
            "admin_report:" + reportId,
            "admin_reports",
            "admin_new_report",
            "listing".equals(type) ? "New Listing Report" : "New Seller Report",
            adminMsg,
            targetListingId,
            reportId,
            null,
            "/admin?view=reports&reportId=" + reportId
        );

        Map<String, Object> created = findReportRowById(conn, reportId, false)
            .orElseThrow(() -> new SQLException("Created report missing."));
        conn.commit();
        return created;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public List<Map<String, Object>> findMyReports(long reporterUserId) throws SQLException {
    String sql = """
        SELECT r.id, r.type, r.target_listing_id, l.title AS target_title,
               r.target_seller_id, su.name AS target_seller_name,
               r.reason_category, r.status, r.created_at, r.updated_at
        FROM reports r
        LEFT JOIN listings l ON l.id = r.target_listing_id
        LEFT JOIN users su ON su.id = r.target_seller_id
        WHERE r.reporter_user_id = ?
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 50
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, reporterUserId);
      List<Map<String, Object>> list = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          list.add(mapMyReportRow(rs));
        }
      }
      return list;
    }
  }

  public Map<String, Object> findAdminReports(String typeFilter, String statusFilter, String reasonFilter, int page, int pageSize)
      throws SQLException {
    StringBuilder where = new StringBuilder(" WHERE 1=1");
    List<Object> params = new ArrayList<>();
    if (typeFilter != null && !"all".equals(typeFilter)) {
      where.append(" AND r.type = ?");
      params.add(typeFilter);
    }
    if (statusFilter != null && !"all".equals(statusFilter)) {
      where.append(" AND r.status = ?");
      params.add(statusFilter);
    }
    if (reasonFilter != null && !"all".equals(reasonFilter)) {
      where.append(" AND r.reason_category = ?");
      params.add(reasonFilter);
    }

    String countsSql = """
        SELECT
          COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_cnt,
          COALESCE(SUM(CASE WHEN status = 'under_review' THEN 1 ELSE 0 END), 0) AS review_cnt,
          COALESCE(SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_cnt,
          COALESCE(SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END), 0) AS dismissed_cnt
        FROM reports
        """;
    String countFilteredSql = "SELECT COUNT(*) FROM reports r" + where;
    String listSql = """
        SELECT r.*, ru.name AS reporter_name, su.name AS target_seller_name,
               l.title AS target_title, adm.name AS resolved_by_name
        FROM reports r
        INNER JOIN users ru ON ru.id = r.reporter_user_id
        INNER JOIN users su ON su.id = r.target_seller_id
        LEFT JOIN listings l ON l.id = r.target_listing_id
        LEFT JOIN users adm ON adm.id = r.resolved_by_user_id
        """ + where + " ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?";

    try (Connection conn = dbManager.openConnection()) {
      Map<String, Object> counts = new LinkedHashMap<>();
      try (PreparedStatement stmt = conn.prepareStatement(countsSql);
           ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          counts.put("open", rs.getLong("open_cnt"));
          counts.put("under_review", rs.getLong("review_cnt"));
          counts.put("resolved", rs.getLong("resolved_cnt"));
          counts.put("dismissed", rs.getLong("dismissed_cnt"));
        }
      }

      long total = 0;
      try (PreparedStatement stmt = conn.prepareStatement(countFilteredSql)) {
        bindParams(stmt, params);
        try (ResultSet rs = stmt.executeQuery()) {
          if (rs.next()) {
            total = rs.getLong(1);
          }
        }
      }

      List<Map<String, Object>> items = new ArrayList<>();
      int offset = (page - 1) * pageSize;
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        int nextIdx = bindParams(stmt, params);
        stmt.setInt(nextIdx, pageSize);
        stmt.setInt(nextIdx + 1, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            items.add(mapAdminReportRow(rs));
          }
        }
      }

      int totalPages = total == 0 ? 0 : (int) ((total + pageSize - 1) / pageSize);
      Map<String, Object> res = new LinkedHashMap<>();
      res.put("items", items);
      res.put("counts", counts);
      res.put("pagination", Map.of("page", page, "pageSize", pageSize, "total", total, "totalPages", totalPages));
      return res;
    }
  }

  public Map<String, Object> updateAdminReport(
      long reportId,
      AuthUser admin,
      String nextStatus,
      int expectedVersion,
      String resolutionNote
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        String lockSql = """
            SELECT id, reporter_user_id, target_seller_id, status, version, resolution_note
            FROM reports WHERE id = ? LIMIT 1 FOR UPDATE
            """;
        long reporterId;
        long targetSellerId;
        String curStatus;
        int curVersion;
        String curNote;
        try (PreparedStatement stmt = conn.prepareStatement(lockSql)) {
          stmt.setLong(1, reportId);
          try (ResultSet rs = stmt.executeQuery()) {
            if (!rs.next()) {
              throw new ApiException(404, "Not Found", "REPORT_NOT_FOUND", "Report not found.");
            }
            reporterId = rs.getLong("reporter_user_id");
            targetSellerId = rs.getLong("target_seller_id");
            curStatus = rs.getString("status");
            curVersion = rs.getInt("version");
            curNote = rs.getString("resolution_note");
          }
        }

        if (reporterId == admin.id() || targetSellerId == admin.id()) {
          throw ApiException.forbidden(
              "SELF_MODERATION_FORBIDDEN",
              "You cannot moderate a report involving your own account, submission, or listing."
          );
        }
        if (curVersion != expectedVersion) {
          throw ApiException.conflict(
              "STALE_REPORT_VERSION",
              "This report was updated by another administrator. Refresh and try again."
          );
        }
        if ("resolved".equals(curStatus) || "dismissed".equals(curStatus)) {
          throw ApiException.conflict(
              "REPORT_ALREADY_FINALIZED",
              "This report has already been marked " + curStatus + "."
          );
        }

        boolean isFinal = "resolved".equals(nextStatus) || "dismissed".equals(nextStatus);
        String nextNote = resolutionNote != null ? resolutionNote : curNote;
        String updSql = """
            UPDATE reports
            SET status = ?,
                version = version + 1,
                resolution_note = ?,
                resolved_by_user_id = CASE WHEN ? THEN ? ELSE resolved_by_user_id END,
                resolved_at = CASE WHEN ? THEN CURRENT_TIMESTAMP(3) ELSE resolved_at END
            WHERE id = ? AND version = ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updSql)) {
          stmt.setString(1, nextStatus);
          if (nextNote == null) {
            stmt.setNull(2, Types.VARCHAR);
          } else {
            stmt.setString(2, nextNote);
          }
          stmt.setBoolean(3, isFinal);
          stmt.setLong(4, admin.id());
          stmt.setBoolean(5, isFinal);
          stmt.setLong(6, reportId);
          stmt.setInt(7, expectedVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REPORT_VERSION", "Concurrent update modified this report.");
          }
        }

        Map<String, Object> updated = findReportRowById(conn, reportId, true)
            .orElseThrow(() -> new SQLException("Updated report missing."));
        conn.commit();
        return updated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  // ── 2. Website Feedback ────────────────────────────────────────────────────

  public record FeedbackCreateOutcome(boolean created, Map<String, Object> feedback) {}

  public FeedbackCreateOutcome createFeedback(
      AuthUser submitter,
      String category,
      String subject,
      String body,
      String contextJson,
      String clientRequestId
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        if (clientRequestId != null) {
          String checkSql = "SELECT id FROM website_feedback WHERE submitter_user_id = ? AND client_request_id = ? LIMIT 1";
          try (PreparedStatement stmt = conn.prepareStatement(checkSql)) {
            stmt.setLong(1, submitter.id());
            stmt.setString(2, clientRequestId);
            try (ResultSet rs = stmt.executeQuery()) {
              if (rs.next()) {
                Map<String, Object> existing = findFeedbackRowById(conn, rs.getLong("id"), false).orElseThrow();
                conn.commit();
                return new FeedbackCreateOutcome(false, existing);
              }
            }
          }
        }

        String insSql = """
            INSERT INTO website_feedback (
              submitter_user_id, category, subject, body, context_json, client_request_id, status, version
            )
            VALUES (?, ?, ?, ?, ?, ?, 'new', 1)
            """;
        long feedbackId;
        try (PreparedStatement stmt = conn.prepareStatement(insSql, Statement.RETURN_GENERATED_KEYS)) {
          stmt.setLong(1, submitter.id());
          stmt.setString(2, category);
          setNullableString(stmt, 3, subject);
          stmt.setString(4, body);
          setNullableString(stmt, 5, contextJson);
          setNullableString(stmt, 6, clientRequestId);
          stmt.executeUpdate();
          try (ResultSet keys = stmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new SQLException("Failed to obtain feedback ID.");
            }
            feedbackId = keys.getLong(1);
          }
        }

        String suffix = (subject != null && !subject.isBlank()) ? ": \"" + subject + "\"" : ".";
        NotificationDao.notifyActiveAdminsWithinTransaction(
            conn,
            "admin_feedback:" + feedbackId,
            "admin_feedback",
            "admin_feedback",
            "New Website Feedback",
            submitter.name() + " sent " + category.replace('_', ' ') + suffix,
            null,
            null,
            feedbackId,
            "/admin?view=feedback&feedbackId=" + feedbackId
        );

        Map<String, Object> created = findFeedbackRowById(conn, feedbackId, false).orElseThrow();
        conn.commit();
        return new FeedbackCreateOutcome(true, created);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public List<Map<String, Object>> findMyFeedback(long submitterUserId) throws SQLException {
    String sql = """
        SELECT id, category, subject, body, status, created_at, updated_at
        FROM website_feedback
        WHERE submitter_user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT 50
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, submitterUserId);
      List<Map<String, Object>> list = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          list.add(mapMyFeedbackRow(rs));
        }
      }
      return list;
    }
  }

  public Map<String, Object> findAdminFeedback(String categoryFilter, String statusFilter, int page, int pageSize)
      throws SQLException {
    StringBuilder where = new StringBuilder(" WHERE 1=1");
    List<Object> params = new ArrayList<>();
    if (categoryFilter != null && !"all".equals(categoryFilter)) {
      where.append(" AND f.category = ?");
      params.add(categoryFilter);
    }
    if (statusFilter != null && !"all".equals(statusFilter)) {
      where.append(" AND f.status = ?");
      params.add(statusFilter);
    }

    String countsSql = """
        SELECT
          COALESCE(SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END), 0) AS new_cnt,
          COALESCE(SUM(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END), 0) AS reviewed_cnt,
          COALESCE(SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_cnt,
          COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0) AS archived_cnt
        FROM website_feedback
        """;
    String countFilteredSql = "SELECT COUNT(*) FROM website_feedback f" + where;
    String listSql = """
        SELECT f.*, su.name AS submitter_name, adm.name AS reviewed_by_name
        FROM website_feedback f
        INNER JOIN users su ON su.id = f.submitter_user_id
        LEFT JOIN users adm ON adm.id = f.reviewed_by_user_id
        """ + where + " ORDER BY f.created_at DESC, f.id DESC LIMIT ? OFFSET ?";

    try (Connection conn = dbManager.openConnection()) {
      Map<String, Object> counts = new LinkedHashMap<>();
      try (PreparedStatement stmt = conn.prepareStatement(countsSql);
           ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          counts.put("new", rs.getLong("new_cnt"));
          counts.put("reviewed", rs.getLong("reviewed_cnt"));
          counts.put("resolved", rs.getLong("resolved_cnt"));
          counts.put("archived", rs.getLong("archived_cnt"));
        }
      }

      long total = 0;
      try (PreparedStatement stmt = conn.prepareStatement(countFilteredSql)) {
        bindParams(stmt, params);
        try (ResultSet rs = stmt.executeQuery()) {
          if (rs.next()) total = rs.getLong(1);
        }
      }

      List<Map<String, Object>> items = new ArrayList<>();
      int offset = (page - 1) * pageSize;
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        int nextIdx = bindParams(stmt, params);
        stmt.setInt(nextIdx, pageSize);
        stmt.setInt(nextIdx + 1, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            items.add(mapAdminFeedbackRow(rs));
          }
        }
      }

      int totalPages = total == 0 ? 0 : (int) ((total + pageSize - 1) / pageSize);
      Map<String, Object> res = new LinkedHashMap<>();
      res.put("items", items);
      res.put("counts", counts);
      res.put("pagination", Map.of("page", page, "pageSize", pageSize, "total", total, "totalPages", totalPages));
      return res;
    }
  }

  public Map<String, Object> updateAdminFeedback(
      long feedbackId,
      AuthUser admin,
      String nextStatus,
      int expectedVersion,
      String adminNote
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        int curVersion;
        String curNote;
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT version, admin_note FROM website_feedback WHERE id = ? LIMIT 1 FOR UPDATE")) {
          stmt.setLong(1, feedbackId);
          try (ResultSet rs = stmt.executeQuery()) {
            if (!rs.next()) {
              throw new ApiException(404, "Not Found", "FEEDBACK_NOT_FOUND", "Feedback entry not found.");
            }
            curVersion = rs.getInt("version");
            curNote = rs.getString("admin_note");
          }
        }
        if (curVersion != expectedVersion) {
          throw ApiException.conflict(
              "STALE_FEEDBACK_VERSION",
              "This feedback item was updated by another administrator. Refresh and try again."
          );
        }

        String nextNote = adminNote != null ? adminNote : curNote;
        String updSql = """
            UPDATE website_feedback
            SET status = ?, version = version + 1, admin_note = ?,
                reviewed_by_user_id = ?, reviewed_at = CURRENT_TIMESTAMP(3)
            WHERE id = ? AND version = ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updSql)) {
          stmt.setString(1, nextStatus);
          setNullableString(stmt, 2, nextNote);
          stmt.setLong(3, admin.id());
          stmt.setLong(4, feedbackId);
          stmt.setInt(5, expectedVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_FEEDBACK_VERSION", "Concurrent update modified feedback.");
          }
        }
        Map<String, Object> updated = findFeedbackRowById(conn, feedbackId, true).orElseThrow();
        conn.commit();
        return updated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  // ── 3. Seller Reviews & Reputation ─────────────────────────────────────────

  public Map<String, Object> getSellerReviews(long sellerId, AuthUser viewerOrNull, int page, int pageSize)
      throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      Map<String, Object> sellerSummary = loadSellerSummary(conn, sellerId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "SELLER_NOT_FOUND", "Seller not found."));

      boolean isAdminViewer = viewerOrNull != null && viewerOrNull.isAdmin();
      String histSql = """
          SELECT rating, COUNT(*) AS cnt
          FROM seller_reviews
          WHERE seller_user_id = ? AND hidden = 0 AND deleted_at IS NULL
          GROUP BY rating
          """;
      Map<String, Long> histogram = new LinkedHashMap<>();
      for (String star : List.of("1", "2", "3", "4", "5")) {
        histogram.put(star, 0L);
      }
      long visibleTotal = 0;
      try (PreparedStatement stmt = conn.prepareStatement(histSql)) {
        stmt.setLong(1, sellerId);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            int r = rs.getInt("rating");
            long c = rs.getLong("cnt");
            if (r >= 1 && r <= 5) {
              histogram.put(String.valueOf(r), c);
              visibleTotal += c;
            }
          }
        }
      }
      sellerSummary.put("ratingHistogram", histogram);

      int offset = (page - 1) * pageSize;
      String listSql = """
          SELECT sr.*, ru.name AS reviewer_name
          FROM seller_reviews sr
          INNER JOIN users ru ON ru.id = sr.reviewer_user_id
          WHERE sr.seller_user_id = ? AND sr.hidden = 0 AND sr.deleted_at IS NULL
          ORDER BY sr.created_at DESC, sr.id DESC
          LIMIT ? OFFSET ?
          """;
      List<Map<String, Object>> items = new ArrayList<>();
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        stmt.setLong(1, sellerId);
        stmt.setInt(2, pageSize);
        stmt.setInt(3, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            items.add(mapReviewRow(rs, viewerOrNull == null ? null : viewerOrNull.id(), isAdminViewer));
          }
        }
      }

      Map<String, Object> eligibility = new LinkedHashMap<>();
      if (viewerOrNull == null) {
        eligibility.put("eligible", false);
        eligibility.put("reason", "AUTH_REQUIRED");
        eligibility.put("hasExistingReview", false);
        eligibility.put("myReview", null);
      } else if (viewerOrNull.id() == sellerId) {
        eligibility.put("eligible", false);
        eligibility.put("reason", "SELF_REVIEW");
        eligibility.put("hasExistingReview", false);
        eligibility.put("myReview", null);
      } else {
        Map<String, Object> myReview = findActiveReviewByPair(conn, sellerId, viewerOrNull.id(), isAdminViewer).orElse(null);
        TwoWayCheck inter = checkTwoWayChatInteraction(conn, viewerOrNull.id(), sellerId);
        eligibility.put("eligible", inter.eligible());
        eligibility.put("reason", inter.reason());
        eligibility.put("hasExistingReview", myReview != null);
        eligibility.put("myReview", myReview);
      }

      int totalPages = visibleTotal == 0 ? 0 : (int) ((visibleTotal + pageSize - 1) / pageSize);
      Map<String, Object> result = new LinkedHashMap<>();
      result.put("seller", sellerSummary);
      result.put("items", items);
      result.put("eligibility", eligibility);
      result.put("pagination", Map.of("page", page, "pageSize", pageSize, "total", visibleTotal, "totalPages", totalPages));
      return result;
    }
  }

  public Map<String, Object> createSellerReview(long sellerId, AuthUser reviewer, int rating, String comment)
      throws SQLException {
    if (sellerId == reviewer.id()) {
      throw ApiException.forbidden("SELF_REVIEW_FORBIDDEN", "You cannot review your own seller profile.");
    }
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        lockUserRowOrThrow(conn, sellerId, "SELLER_NOT_FOUND", "Seller not found.");
        TwoWayCheck inter = checkTwoWayChatInteraction(conn, reviewer.id(), sellerId);
        if (!inter.eligible()) {
          throw ApiException.forbidden(
              "REVIEW_INTERACTION_REQUIRED",
              "You can rate a seller after exchanging at least one two-way chat conversation with them."
          );
        }

        Optional<ReviewMeta> existingOpt = findReviewMetaForUpdate(conn, sellerId, reviewer.id());
        if (existingOpt.isPresent() && existingOpt.get().deletedAt() == null) {
          throw ApiException.conflict(
              "DUPLICATE_REVIEW",
              "You have already reviewed this seller. You can edit or remove your existing review instead."
          );
        }

        long reviewId;
        if (existingOpt.isPresent()) {
          // Reactivate previously deleted review row cleanly
          reviewId = existingOpt.get().id();
          String updSql = """
              UPDATE seller_reviews
              SET conversation_id = ?, rating = ?, comment = ?, hidden = 0,
                  moderation_reason = NULL, moderated_by_user_id = NULL, moderated_at = NULL,
                  deleted_at = NULL
              WHERE id = ?
              """;
          try (PreparedStatement stmt = conn.prepareStatement(updSql)) {
            setNullableLong(stmt, 1, inter.conversationId());
            stmt.setInt(2, rating);
            stmt.setString(3, comment);
            stmt.setLong(4, reviewId);
            stmt.executeUpdate();
          }
        } else {
          String insSql = """
              INSERT INTO seller_reviews (seller_user_id, reviewer_user_id, conversation_id, rating, comment)
              VALUES (?, ?, ?, ?, ?)
              """;
          try (PreparedStatement stmt = conn.prepareStatement(insSql, Statement.RETURN_GENERATED_KEYS)) {
            stmt.setLong(1, sellerId);
            stmt.setLong(2, reviewer.id());
            setNullableLong(stmt, 3, inter.conversationId());
            stmt.setInt(4, rating);
            stmt.setString(5, comment);
            stmt.executeUpdate();
            try (ResultSet keys = stmt.getGeneratedKeys()) {
              if (!keys.next()) throw new SQLException("Failed to create seller review.");
              reviewId = keys.getLong(1);
            }
          }
        }

        recomputeSellerRatingAggregates(conn, sellerId);
        Map<String, Object> review = findActiveReviewByPair(conn, sellerId, reviewer.id(), reviewer.isAdmin()).orElseThrow();
        Map<String, Object> seller = loadSellerSummary(conn, sellerId).orElseThrow();
        conn.commit();
        return Map.of("review", review, "seller", seller);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Map<String, Object> updateOwnSellerReview(long sellerId, AuthUser reviewer, int rating, String comment)
      throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        lockUserRowOrThrow(conn, sellerId, "SELLER_NOT_FOUND", "Seller not found.");
        ReviewMeta meta = findReviewMetaForUpdate(conn, sellerId, reviewer.id())
            .filter(r -> r.deletedAt() == null)
            .orElseThrow(() -> new ApiException(404, "Not Found", "REVIEW_NOT_FOUND", "You have not reviewed this seller yet."));

        if (meta.hidden()) {
          throw ApiException.forbidden(
              "REVIEW_MODERATED",
              "This review was moderated by campus administration and cannot be edited directly."
          );
        }

        try (PreparedStatement stmt = conn.prepareStatement(
            "UPDATE seller_reviews SET rating = ?, comment = ? WHERE id = ?")) {
          stmt.setInt(1, rating);
          stmt.setString(2, comment);
          stmt.setLong(3, meta.id());
          stmt.executeUpdate();
        }

        recomputeSellerRatingAggregates(conn, sellerId);
        Map<String, Object> review = findActiveReviewByPair(conn, sellerId, reviewer.id(), reviewer.isAdmin()).orElseThrow();
        Map<String, Object> seller = loadSellerSummary(conn, sellerId).orElseThrow();
        conn.commit();
        return Map.of("review", review, "seller", seller);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Map<String, Object> deleteOwnSellerReview(long sellerId, AuthUser reviewer) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        lockUserRowOrThrow(conn, sellerId, "SELLER_NOT_FOUND", "Seller not found.");
        ReviewMeta meta = findReviewMetaForUpdate(conn, sellerId, reviewer.id())
            .filter(r -> r.deletedAt() == null)
            .orElseThrow(() -> new ApiException(404, "Not Found", "REVIEW_NOT_FOUND", "No active review found to remove."));

        try (PreparedStatement stmt = conn.prepareStatement(
            "UPDATE seller_reviews SET deleted_at = CURRENT_TIMESTAMP(3) WHERE id = ?")) {
          stmt.setLong(1, meta.id());
          stmt.executeUpdate();
        }

        recomputeSellerRatingAggregates(conn, sellerId);
        Map<String, Object> seller = loadSellerSummary(conn, sellerId).orElseThrow();
        conn.commit();
        return Map.of("deleted", true, "seller", seller);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Map<String, Object> moderateSellerReview(long reviewId, AuthUser admin, boolean hidden, String reason)
      throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        String lockSql = "SELECT seller_user_id, reviewer_user_id, deleted_at FROM seller_reviews WHERE id = ? LIMIT 1 FOR UPDATE";
        long sellerId;
        long reviewerId;
        try (PreparedStatement stmt = conn.prepareStatement(lockSql)) {
          stmt.setLong(1, reviewId);
          try (ResultSet rs = stmt.executeQuery()) {
            if (!rs.next() || rs.getTimestamp("deleted_at") != null) {
              throw new ApiException(404, "Not Found", "REVIEW_NOT_FOUND", "Active review not found.");
            }
            sellerId = rs.getLong("seller_user_id");
            reviewerId = rs.getLong("reviewer_user_id");
          }
        }
        if (sellerId == admin.id() || reviewerId == admin.id()) {
          throw ApiException.forbidden(
              "SELF_MODERATION_FORBIDDEN",
              "Administrators cannot moderate reviews involving their own account."
          );
        }

        lockUserRowOrThrow(conn, sellerId, "SELLER_NOT_FOUND", "Seller not found.");
        String updSql = """
            UPDATE seller_reviews
            SET hidden = ?, moderation_reason = ?, moderated_by_user_id = ?, moderated_at = CURRENT_TIMESTAMP(3)
            WHERE id = ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updSql)) {
          stmt.setBoolean(1, hidden);
          stmt.setString(2, reason);
          stmt.setLong(3, admin.id());
          stmt.setLong(4, reviewId);
          stmt.executeUpdate();
        }

        recomputeSellerRatingAggregates(conn, sellerId);
        Map<String, Object> review = findReviewById(conn, reviewId, admin.id(), true).orElseThrow();
        Map<String, Object> seller = loadSellerSummary(conn, sellerId).orElseThrow();
        conn.commit();
        return Map.of("review", review, "seller", seller);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  // ── 4. Seller Other Approved Listings ──────────────────────────────────────

  public List<ListingRecord> findSellerPublicListings(long sellerId, Long excludeListingId, int limit)
      throws SQLException {
    int safeLimit = Math.min(Math.max(1, limit), 12);
    StringBuilder sql = new StringBuilder(ListingDao.BASE_LISTING_SELECT)
        .append(" WHERE l.seller_id = ? AND l.status = 'approved' AND l.deleted_at IS NULL ");
    if (excludeListingId != null) {
      sql.append(" AND l.id <> ? ");
    }
    sql.append(" ORDER BY l.created_at DESC, l.id DESC LIMIT ?");

    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql.toString())) {
      int idx = 1;
      stmt.setLong(idx++, sellerId);
      if (excludeListingId != null) {
        stmt.setLong(idx++, excludeListingId);
      }
      stmt.setInt(idx, safeLimit);

      List<ListingRecord> rows = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          rows.add(ListingDao.mapListingRow(rs));
        }
      }
      return ListingDao.hydratePhotosAndPendingEdits(conn, rows, false);
    }
  }

  // ── 5. Saved Searches ──────────────────────────────────────────────────────

  public List<Map<String, Object>> listSavedSearches(long userId) throws SQLException {
    String sql = """
        SELECT id, name, filters_json, filter_hash, created_at, updated_at
        FROM saved_searches
        WHERE user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      stmt.setInt(2, MAX_SAVED_SEARCHES_PER_USER);
      List<Map<String, Object>> items = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          items.add(mapSavedSearchRow(rs));
        }
      }
      return items;
    }
  }

  public Map<String, Object> createSavedSearch(
      long userId,
      String name,
      String canonicalFiltersJson,
      String filterHash
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        try (PreparedStatement dupStmt = conn.prepareStatement(
            "SELECT id FROM saved_searches WHERE user_id = ? AND filter_hash = ? LIMIT 1 FOR UPDATE")) {
          dupStmt.setLong(1, userId);
          dupStmt.setString(2, filterHash);
          try (ResultSet rs = dupStmt.executeQuery()) {
            if (rs.next()) {
              throw ApiException.conflict(
                  "DUPLICATE_SAVED_SEARCH",
                  "You already have a saved search with these exact filters."
              );
            }
          }
        }

        int existingCount = 0;
        try (PreparedStatement cntStmt = conn.prepareStatement(
            "SELECT COUNT(*) FROM saved_searches WHERE user_id = ? FOR UPDATE")) {
          cntStmt.setLong(1, userId);
          try (ResultSet rs = cntStmt.executeQuery()) {
            if (rs.next()) existingCount = rs.getInt(1);
          }
        }
        if (existingCount >= MAX_SAVED_SEARCHES_PER_USER) {
          throw ApiException.conflict(
              "SAVED_SEARCH_LIMIT_REACHED",
              "You can save up to " + MAX_SAVED_SEARCHES_PER_USER + " searches. Remove an older one first."
          );
        }

        long id;
        try (PreparedStatement insStmt = conn.prepareStatement(
            "INSERT INTO saved_searches (user_id, name, filters_json, filter_hash) VALUES (?, ?, ?, ?)",
            Statement.RETURN_GENERATED_KEYS)) {
          insStmt.setLong(1, userId);
          insStmt.setString(2, name);
          insStmt.setString(3, canonicalFiltersJson);
          insStmt.setString(4, filterHash);
          insStmt.executeUpdate();
          try (ResultSet keys = insStmt.getGeneratedKeys()) {
            if (!keys.next()) throw new SQLException("Failed to create saved search.");
            id = keys.getLong(1);
          }
        }

        Map<String, Object> created = findSavedSearchById(conn, id, userId).orElseThrow();
        conn.commit();
        return created;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Map<String, Object> renameSavedSearch(long userId, long searchId, String name) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      try (PreparedStatement stmt = conn.prepareStatement(
          "UPDATE saved_searches SET name = ? WHERE id = ? AND user_id = ?")) {
        stmt.setString(1, name);
        stmt.setLong(2, searchId);
        stmt.setLong(3, userId);
        if (stmt.executeUpdate() != 1) {
          throw new ApiException(404, "Not Found", "SAVED_SEARCH_NOT_FOUND", "Saved search not found.");
        }
      }
      return findSavedSearchById(conn, searchId, userId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "SAVED_SEARCH_NOT_FOUND", "Saved search not found."));
    }
  }

  public void deleteSavedSearch(long userId, long searchId) throws SQLException {
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(
             "DELETE FROM saved_searches WHERE id = ? AND user_id = ?")) {
      stmt.setLong(1, searchId);
      stmt.setLong(2, userId);
      if (stmt.executeUpdate() != 1) {
        throw new ApiException(404, "Not Found", "SAVED_SEARCH_NOT_FOUND", "Saved search not found.");
      }
    }
  }

  // ── 6. View Tracking & Seller Analytics ────────────────────────────────────

  public Map<String, Object> recordListingView(long listingId, AuthUser optionalActor, String viewerKey)
      throws SQLException {
    String dedupId = optionalActor != null
        ? "u_" + optionalActor.id()
        : (viewerKey != null ? "g_" + viewerKey : null);
    if (dedupId == null) {
      return Map.of("counted", false, "reason", "NO_VIEWER_SESSION_KEY");
    }

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        long sellerId;
        String status;
        int currentViews;
        Timestamp deletedAt;
        try (PreparedStatement lStmt = conn.prepareStatement(
            "SELECT seller_id, status, view_count, deleted_at FROM listings WHERE id = ? LIMIT 1 FOR UPDATE")) {
          lStmt.setLong(1, listingId);
          try (ResultSet rs = lStmt.executeQuery()) {
            if (!rs.next() || rs.getTimestamp("deleted_at") != null) {
              throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
            }
            sellerId = rs.getLong("seller_id");
            status = rs.getString("status");
            currentViews = Math.max(0, rs.getInt("view_count"));
          }
        }

        if (!"approved".equals(status)) {
          conn.commit();
          return Map.of("counted", false, "reason", "NON_PUBLIC_LISTING", "viewCount", currentViews);
        }
        if (optionalActor != null && optionalActor.id() == sellerId) {
          conn.commit();
          return Map.of("counted", false, "reason", "OWNER_EXCLUDED", "viewCount", currentViews);
        }

        Instant lastViewed = null;
        try (PreparedStatement dStmt = conn.prepareStatement(
            "SELECT last_viewed_at FROM listing_view_dedup WHERE listing_id = ? AND viewer_key = ? LIMIT 1 FOR UPDATE")) {
          dStmt.setLong(1, listingId);
          dStmt.setString(2, dedupId);
          try (ResultSet rs = dStmt.executeQuery()) {
            if (rs.next()) {
              Timestamp ts = rs.getTimestamp("last_viewed_at");
              lastViewed = ts == null ? null : ts.toInstant();
            }
          }
        }

        long nowMs = System.currentTimeMillis();
        if (lastViewed != null && (nowMs - lastViewed.toEpochMilli()) < VIEW_DEDUP_WINDOW_MS) {
          conn.commit();
          return Map.of("counted", false, "reason", "DEDUPLICATED", "viewCount", currentViews);
        }

        Timestamp nowTs = new Timestamp(nowMs);
        String upsertDedup = """
            INSERT INTO listing_view_dedup (listing_id, viewer_key, last_viewed_at)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE last_viewed_at = VALUES(last_viewed_at)
            """;
        try (PreparedStatement stmt = conn.prepareStatement(upsertDedup)) {
          stmt.setLong(1, listingId);
          stmt.setString(2, dedupId);
          stmt.setTimestamp(3, nowTs);
          stmt.executeUpdate();
        }

        LocalDate todayUtc = LocalDate.now(ZoneOffset.UTC);
        String upsertDaily = """
            INSERT INTO listing_daily_views (listing_id, view_date, view_count)
            VALUES (?, ?, 1)
            ON DUPLICATE KEY UPDATE view_count = view_count + 1
            """;
        try (PreparedStatement stmt = conn.prepareStatement(upsertDaily)) {
          stmt.setLong(1, listingId);
          stmt.setDate(2, Date.valueOf(todayUtc));
          stmt.executeUpdate();
        }

        int nextViews = currentViews + 1;
        try (PreparedStatement stmt = conn.prepareStatement(
            "UPDATE listings SET view_count = ? WHERE id = ?")) {
          stmt.setInt(1, nextViews);
          stmt.setLong(2, listingId);
          stmt.executeUpdate();
        }

        conn.commit();
        return Map.of("counted", true, "reason", "RECORDED", "viewCount", nextViews);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Map<String, Object> getSellerAnalytics(long sellerId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      String listSql = """
          SELECT id, title, status, price, created_at, view_count, wishlist_count, enquiry_count
          FROM listings
          WHERE seller_id = ? AND deleted_at IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT 100
          """;
      int totalListings = 0;
      int approvedListings = 0;
      int pendingListings = 0;
      int rejectedListings = 0;
      int soldListings = 0;
      int totalViews = 0;
      int totalWishlistSaves = 0;
      int totalEnquiries = 0;

      List<Map<String, Object>> listingRows = new ArrayList<>();
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        stmt.setLong(1, sellerId);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            totalListings++;
            String status = rs.getString("status");
            switch (status) {
              case "approved" -> approvedListings++;
              case "pending" -> pendingListings++;
              case "rejected" -> rejectedListings++;
              case "sold" -> soldListings++;
              default -> {}
            }
            int vc = Math.max(0, rs.getInt("view_count"));
            int wc = Math.max(0, rs.getInt("wishlist_count"));
            int ec = Math.max(0, rs.getInt("enquiry_count"));
            totalViews += vc;
            totalWishlistSaves += wc;
            totalEnquiries += ec;

            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", String.valueOf(rs.getLong("id")));
            row.put("title", rs.getString("title"));
            row.put("status", status);
            BigDecimal price = rs.getBigDecimal("price");
            row.put("price", price == null ? 0 : price.doubleValue());
            Timestamp ts = rs.getTimestamp("created_at");
            row.put("createdAt", ts == null ? null : ts.toInstant().toString());
            row.put("viewCount", vc);
            row.put("wishlistCount", wc);
            row.put("enquiryCount", ec);
            listingRows.add(row);
          }
        }
      }

      double ratingAvg = 0.0;
      int ratingCount = 0;
      try (PreparedStatement uStmt = conn.prepareStatement(
          "SELECT seller_rating_avg, seller_rating_count FROM users WHERE id = ? LIMIT 1")) {
        uStmt.setLong(1, sellerId);
        try (ResultSet rs = uStmt.executeQuery()) {
          if (rs.next()) {
            BigDecimal avg = rs.getBigDecimal("seller_rating_avg");
            ratingAvg = avg == null ? 0.0 : avg.doubleValue();
            ratingCount = rs.getInt("seller_rating_count");
          }
        }
      }

      List<String> days = new ArrayList<>(7);
      Map<String, Integer> dayTotals = new LinkedHashMap<>();
      LocalDate todayUtc = LocalDate.now(ZoneOffset.UTC);
      for (int i = 6; i >= 0; i--) {
        String key = todayUtc.minusDays(i).toString();
        days.add(key);
        dayTotals.put(key, 0);
      }

      String trendSql = """
          SELECT dv.view_date, COALESCE(SUM(dv.view_count), 0) AS total_views
          FROM listing_daily_views dv
          INNER JOIN listings l ON l.id = dv.listing_id
          WHERE l.seller_id = ? AND l.deleted_at IS NULL AND dv.view_date >= ?
          GROUP BY dv.view_date
          """;
      try (PreparedStatement tStmt = conn.prepareStatement(trendSql)) {
        tStmt.setLong(1, sellerId);
        tStmt.setDate(2, Date.valueOf(todayUtc.minusDays(6)));
        try (ResultSet rs = tStmt.executeQuery()) {
          while (rs.next()) {
            Date d = rs.getDate("view_date");
            if (d != null) {
              String k = d.toLocalDate().toString();
              if (dayTotals.containsKey(k)) {
                dayTotals.put(k, rs.getInt("total_views"));
              }
            }
          }
        }
      }

      List<Map<String, Object>> dailyTrend = new ArrayList<>(7);
      for (String d : days) {
        dailyTrend.add(Map.of("date", d, "views", dayTotals.getOrDefault(d, 0)));
      }

      Map<String, Object> overview = new LinkedHashMap<>();
      overview.put("totalListings", totalListings);
      overview.put("approvedListings", approvedListings);
      overview.put("pendingListings", pendingListings);
      overview.put("rejectedListings", rejectedListings);
      overview.put("soldListings", soldListings);
      overview.put("totalViews", totalViews);
      overview.put("totalWishlistSaves", totalWishlistSaves);
      overview.put("totalEnquiries", totalEnquiries);
      overview.put("sellerRatingAvg", ratingAvg);
      overview.put("sellerRatingCount", ratingCount);
      overview.put("analyticsStartedAt", "2026-12-15");
      overview.put("dedupWindowHours", 6);

      return Map.of("overview", overview, "dailyTrend", dailyTrend, "listings", listingRows);
    }
  }

  // ── Helpers & Hashers ──────────────────────────────────────────────────────

  public static String computeFilterHash(String canonicalJson) {
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] digest = md.digest(canonicalJson.getBytes(StandardCharsets.UTF_8));
      StringBuilder sb = new StringBuilder();
      for (int i = 0; i < 12; i++) {
        sb.append(String.format("%02x", digest[i]));
      }
      return sb.toString();
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException("SHA-256 unavailable", ex);
    }
  }

  private record TwoWayCheck(boolean eligible, String reason, Long conversationId) {}

  private TwoWayCheck checkTwoWayChatInteraction(Connection conn, long reviewerId, long sellerId)
      throws SQLException {
    String sql = """
        SELECT id, buyer_sent_count, seller_sent_count, last_message_seq
        FROM conversations
        WHERE (buyer_id = ? AND seller_id = ?) OR (buyer_id = ? AND seller_id = ?)
        LIMIT 10
        """;
    boolean hasThread = false;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, reviewerId);
      stmt.setLong(2, sellerId);
      stmt.setLong(3, sellerId);
      stmt.setLong(4, reviewerId);
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          long cid = rs.getLong("id");
          int bSent = rs.getInt("buyer_sent_count");
          int sSent = rs.getInt("seller_sent_count");
          long lastSeq = rs.getLong("last_message_seq");
          if (bSent > 0 && sSent > 0) {
            return new TwoWayCheck(true, "TWO_WAY_CHAT", cid);
          }
          if (lastSeq > 0) {
            hasThread = true;
            // Fallback for pre-V009 conversations whose message counters are still zero
            String distinctSendersSql = """
                SELECT COUNT(DISTINCT sender_id) FROM messages WHERE conversation_id = ?
                """;
            try (PreparedStatement mStmt = conn.prepareStatement(distinctSendersSql)) {
              mStmt.setLong(1, cid);
              try (ResultSet mRs = mStmt.executeQuery()) {
                if (mRs.next() && mRs.getInt(1) >= 2) {
                  return new TwoWayCheck(true, "TWO_WAY_CHAT", cid);
                }
              }
            }
          }
        }
      }
    }
    return new TwoWayCheck(false, hasThread ? "NO_TWO_WAY_REPLY" : "NO_INTERACTION", null);
  }

  private record ReviewMeta(long id, boolean hidden, Timestamp deletedAt) {}

  private Optional<ReviewMeta> findReviewMetaForUpdate(Connection conn, long sellerId, long reviewerId)
      throws SQLException {
    String sql = "SELECT id, hidden, deleted_at FROM seller_reviews WHERE seller_user_id = ? AND reviewer_user_id = ? LIMIT 1 FOR UPDATE";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, sellerId);
      stmt.setLong(2, reviewerId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) return Optional.empty();
        return Optional.of(new ReviewMeta(rs.getLong("id"), rs.getBoolean("hidden"), rs.getTimestamp("deleted_at")));
      }
    }
  }

  private void recomputeSellerRatingAggregates(Connection conn, long sellerId) throws SQLException {
    String aggSql = """
        SELECT COALESCE(SUM(rating), 0) AS rating_sum, COUNT(*) AS rating_count
        FROM seller_reviews
        WHERE seller_user_id = ? AND hidden = 0 AND deleted_at IS NULL
        """;
    int sum = 0;
    int count = 0;
    try (PreparedStatement stmt = conn.prepareStatement(aggSql)) {
      stmt.setLong(1, sellerId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          sum = rs.getInt("rating_sum");
          count = rs.getInt("rating_count");
        }
      }
    }
    BigDecimal avg = count > 0
        ? BigDecimal.valueOf(sum).divide(BigDecimal.valueOf(count), 2, RoundingMode.HALF_UP)
        : BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);

    try (PreparedStatement upd = conn.prepareStatement(
        "UPDATE users SET seller_rating_sum = ?, seller_rating_count = ?, seller_rating_avg = ? WHERE id = ?")) {
      upd.setInt(1, sum);
      upd.setInt(2, count);
      upd.setBigDecimal(3, avg);
      upd.setLong(4, sellerId);
      upd.executeUpdate();
    }
  }

  private Optional<Map<String, Object>> loadSellerSummary(Connection conn, long sellerId) throws SQLException {
    String sql = """
        SELECT u.id, u.name, u.department, u.email_verified_at, u.seller_rating_avg, u.seller_rating_count,
               (SELECT COUNT(*) FROM listings l WHERE l.seller_id = u.id AND l.status = 'sold' AND l.deleted_at IS NULL) AS sold_count
        FROM users u
        WHERE u.id = ?
        LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, sellerId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) return Optional.empty();
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("id", String.valueOf(rs.getLong("id")));
        String name = rs.getString("name");
        summary.put("name", (name == null || name.isBlank()) ? "Campus Member" : name);
        summary.put("department", rs.getString("department"));
        summary.put("verifiedStudent", rs.getTimestamp("email_verified_at") != null);
        BigDecimal avg = rs.getBigDecimal("seller_rating_avg");
        summary.put("ratingAvg", avg == null ? 0.0 : avg.doubleValue());
        summary.put("ratingCount", rs.getInt("seller_rating_count"));
        summary.put("soldCount", rs.getLong("sold_count"));
        return Optional.of(summary);
      }
    }
  }

  private Optional<Map<String, Object>> findActiveReviewByPair(
      Connection conn,
      long sellerId,
      long reviewerId,
      boolean isAdminViewer
  ) throws SQLException {
    String sql = """
        SELECT sr.*, ru.name AS reviewer_name
        FROM seller_reviews sr
        INNER JOIN users ru ON ru.id = sr.reviewer_user_id
        WHERE sr.seller_user_id = ? AND sr.reviewer_user_id = ? AND sr.deleted_at IS NULL
        LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, sellerId);
      stmt.setLong(2, reviewerId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapReviewRow(rs, reviewerId, isAdminViewer)) : Optional.empty();
      }
    }
  }

  private Optional<Map<String, Object>> findReviewById(Connection conn, long reviewId, long viewerId, boolean isAdminViewer)
      throws SQLException {
    String sql = """
        SELECT sr.*, ru.name AS reviewer_name
        FROM seller_reviews sr
        INNER JOIN users ru ON ru.id = sr.reviewer_user_id
        WHERE sr.id = ? LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, reviewId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapReviewRow(rs, viewerId, isAdminViewer)) : Optional.empty();
      }
    }
  }

  private Optional<Map<String, Object>> findReportRowById(Connection conn, long reportId, boolean adminShape)
      throws SQLException {
    String sql = """
        SELECT r.*, ru.name AS reporter_name, su.name AS target_seller_name,
               l.title AS target_title, adm.name AS resolved_by_name
        FROM reports r
        INNER JOIN users ru ON ru.id = r.reporter_user_id
        INNER JOIN users su ON su.id = r.target_seller_id
        LEFT JOIN listings l ON l.id = r.target_listing_id
        LEFT JOIN users adm ON adm.id = r.resolved_by_user_id
        WHERE r.id = ? LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, reportId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) return Optional.empty();
        return Optional.of(adminShape ? mapAdminReportRow(rs) : mapMyReportRow(rs));
      }
    }
  }

  private Optional<Map<String, Object>> findFeedbackRowById(Connection conn, long feedbackId, boolean adminShape)
      throws SQLException {
    String sql = """
        SELECT f.*, su.name AS submitter_name, adm.name AS reviewed_by_name
        FROM website_feedback f
        INNER JOIN users su ON su.id = f.submitter_user_id
        LEFT JOIN users adm ON adm.id = f.reviewed_by_user_id
        WHERE f.id = ? LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, feedbackId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) return Optional.empty();
        return Optional.of(adminShape ? mapAdminFeedbackRow(rs) : mapMyFeedbackRow(rs));
      }
    }
  }

  private Optional<Map<String, Object>> findSavedSearchById(Connection conn, long searchId, long userId)
      throws SQLException {
    String sql = "SELECT id, name, filters_json, filter_hash, created_at, updated_at FROM saved_searches WHERE id = ? AND user_id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, searchId);
      stmt.setLong(2, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapSavedSearchRow(rs)) : Optional.empty();
      }
    }
  }

  private Optional<String> loadUserDisplayName(Connection conn, long userId) throws SQLException {
    try (PreparedStatement stmt = conn.prepareStatement("SELECT name FROM users WHERE id = ? LIMIT 1")) {
      stmt.setLong(1, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.ofNullable(rs.getString("name")) : Optional.empty();
      }
    }
  }

  private void lockUserRowOrThrow(Connection conn, long userId, String errorCode, String message)
      throws SQLException {
    try (PreparedStatement stmt = conn.prepareStatement("SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE")) {
      stmt.setLong(1, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          throw new ApiException(404, "Not Found", errorCode, message);
        }
      }
    }
  }

  private static Map<String, Object> mapMyReportRow(ResultSet rs) throws SQLException {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("type", rs.getString("type"));
    long lid = rs.getLong("target_listing_id");
    m.put("targetListingId", rs.wasNull() ? null : String.valueOf(lid));
    m.put("targetTitle", rs.getString("target_title"));
    m.put("targetSellerId", String.valueOf(rs.getLong("target_seller_id")));
    m.put("targetSellerName", rs.getString("target_seller_name"));
    m.put("reasonCategory", rs.getString("reason_category"));
    m.put("status", rs.getString("status"));
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  private static Map<String, Object> mapAdminReportRow(ResultSet rs) throws SQLException {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("type", rs.getString("type"));
    m.put("reporterUid", String.valueOf(rs.getLong("reporter_user_id")));
    m.put("reporterName", rs.getString("reporter_name"));
    long lid = rs.getLong("target_listing_id");
    m.put("targetListingId", rs.wasNull() ? null : String.valueOf(lid));
    m.put("targetTitle", rs.getString("target_title"));
    m.put("targetSellerId", String.valueOf(rs.getLong("target_seller_id")));
    m.put("targetSellerName", rs.getString("target_seller_name"));
    long cid = rs.getLong("conversation_id");
    m.put("conversationId", rs.wasNull() ? null : String.valueOf(cid));
    m.put("reasonCategory", rs.getString("reason_category"));
    m.put("explanation", rs.getString("explanation"));
    m.put("status", rs.getString("status"));
    m.put("version", rs.getInt("version"));
    m.put("resolutionNote", rs.getString("resolution_note"));
    long rby = rs.getLong("resolved_by_user_id");
    m.put("resolvedByUid", rs.wasNull() ? null : String.valueOf(rby));
    m.put("resolvedByName", rs.getString("resolved_by_name"));
    m.put("resolvedAt", toIso(rs.getTimestamp("resolved_at")));
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  private static Map<String, Object> mapMyFeedbackRow(ResultSet rs) throws SQLException {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("category", rs.getString("category"));
    m.put("subject", rs.getString("subject"));
    m.put("body", rs.getString("body"));
    m.put("status", rs.getString("status"));
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> mapAdminFeedbackRow(ResultSet rs) throws SQLException {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("submitterUid", String.valueOf(rs.getLong("submitter_user_id")));
    m.put("submitterName", rs.getString("submitter_name"));
    m.put("category", rs.getString("category"));
    m.put("subject", rs.getString("subject"));
    m.put("body", rs.getString("body"));
    String ctxRaw = rs.getString("context_json");
    Object ctxObj = null;
    if (ctxRaw != null && !ctxRaw.isBlank()) {
      try {
        ctxObj = JsonUtil.fromJson(ctxRaw, Map.class);
      } catch (RuntimeException ignored) {
        ctxObj = null;
      }
    }
    m.put("context", ctxObj);
    m.put("status", rs.getString("status"));
    m.put("version", rs.getInt("version"));
    m.put("adminNote", rs.getString("admin_note"));
    long rby = rs.getLong("reviewed_by_user_id");
    m.put("reviewedByUid", rs.wasNull() ? null : String.valueOf(rby));
    m.put("reviewedByName", rs.getString("reviewed_by_name"));
    m.put("reviewedAt", toIso(rs.getTimestamp("reviewed_at")));
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  private static Map<String, Object> mapReviewRow(ResultSet rs, Long viewerId, boolean isAdminViewer)
      throws SQLException {
    long reviewerId = rs.getLong("reviewer_user_id");
    boolean isOwner = viewerId != null && viewerId == reviewerId;
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("sellerUid", String.valueOf(rs.getLong("seller_user_id")));
    m.put("reviewerUid", (isOwner || isAdminViewer) ? String.valueOf(reviewerId) : null);
    m.put("reviewerName", rs.getString("reviewer_name"));
    m.put("rating", rs.getInt("rating"));
    m.put("comment", rs.getString("comment"));
    m.put("interactionLabel", "Interacted with seller");
    m.put("isOwnReview", isOwner);
    m.put("hidden", rs.getBoolean("hidden"));
    if (isAdminViewer) {
      String modReason = rs.getString("moderation_reason");
      if (modReason != null) {
        m.put("moderationReason", modReason);
      }
    }
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> mapSavedSearchRow(ResultSet rs) throws SQLException {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("id", String.valueOf(rs.getLong("id")));
    m.put("name", rs.getString("name"));
    String fRaw = rs.getString("filters_json");
    Map<String, Object> filters = Map.of();
    if (fRaw != null && !fRaw.isBlank()) {
      try {
        Map<String, Object> parsed = JsonUtil.fromJson(fRaw, Map.class);
        if (parsed != null) filters = parsed;
      } catch (RuntimeException ignored) {
        filters = Map.of();
      }
    }
    m.put("filters", filters);
    m.put("filterHash", rs.getString("filter_hash"));
    m.put("createdAt", toIso(rs.getTimestamp("created_at")));
    m.put("updatedAt", toIso(rs.getTimestamp("updated_at")));
    return m;
  }

  private static String toIso(Timestamp ts) {
    return ts == null ? null : ts.toInstant().toString();
  }

  private static void setNullableString(PreparedStatement stmt, int idx, String value) throws SQLException {
    if (value == null) {
      stmt.setNull(idx, Types.VARCHAR);
    } else {
      stmt.setString(idx, value);
    }
  }

  private static void setNullableLong(PreparedStatement stmt, int idx, Long value) throws SQLException {
    if (value == null) {
      stmt.setNull(idx, Types.BIGINT);
    } else {
      stmt.setLong(idx, value);
    }
  }

  private static int bindParams(PreparedStatement stmt, List<Object> params) throws SQLException {
    int idx = 1;
    for (Object val : params) {
      stmt.setObject(idx++, val);
    }
    return idx;
  }

  private static void safeRollback(Connection conn, Throwable ex) {
    try {
      conn.rollback();
    } catch (SQLException rollbackEx) {
      ex.addSuppressed(rollbackEx);
    }
  }

  private static void restoreAutoCommit(Connection conn, boolean prevAuto) {
    try {
      conn.setAutoCommit(prevAuto);
    } catch (SQLException ignored) {
      // ignore
    }
  }
}
