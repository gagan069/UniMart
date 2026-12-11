package com.unimart.messaging;

import com.unimart.http.ApiException;

import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure validation and normalization helpers for native UniMart messaging.
 */
public final class MessagingValidator {
  public static final int MAX_MESSAGE_LENGTH = 1000;
  public static final int MAX_CLIENT_MESSAGE_ID_LENGTH = 64;
  public static final int MAX_PREVIEW_LENGTH = 120;

  public static final int DEFAULT_CONVERSATIONS_PAGE_SIZE = 20;
  public static final int MAX_CONVERSATIONS_PAGE_SIZE = 50;
  public static final int DEFAULT_MESSAGES_PAGE_SIZE = 40;
  public static final int MAX_MESSAGES_PAGE_SIZE = 100;

  public static final List<String> ALLOWED_REACTIONS = List.of("❤️", "👍", "😊", "👏", "🔥");
  private static final Set<String> ALLOWED_REACTION_SET = Set.copyOf(ALLOWED_REACTIONS);
  private static final Pattern SAFE_CLIENT_MESSAGE_ID = Pattern.compile("^[A-Za-z0-9._:-]{1,64}$");

  private MessagingValidator() {}

  public static String validateMessageBody(String rawBody) {
    if (rawBody == null) {
      throw ApiException.badRequest("EMPTY_MESSAGE", "Message body cannot be empty.");
    }
    if (rawBody.indexOf('\0') >= 0) {
      throw ApiException.badRequest("INVALID_MESSAGE", "Message contains unsupported control characters.");
    }
    String normalized = rawBody.replace("\r\n", "\n").replace('\r', '\n').trim();
    if (normalized.isEmpty()) {
      throw ApiException.badRequest("EMPTY_MESSAGE", "Message cannot be empty or whitespace-only.");
    }
    if (normalized.length() > MAX_MESSAGE_LENGTH) {
      throw ApiException.badRequest(
          "MESSAGE_TOO_LONG",
          "Message cannot exceed " + MAX_MESSAGE_LENGTH + " characters."
      );
    }
    return normalized;
  }

  public static String validateClientMessageId(String rawClientMessageId) {
    if (rawClientMessageId == null || rawClientMessageId.isBlank()) {
      throw ApiException.badRequest("INVALID_CLIENT_MESSAGE_ID", "clientMessageId is required.");
    }
    String trimmed = rawClientMessageId.trim();
    if (trimmed.length() > MAX_CLIENT_MESSAGE_ID_LENGTH) {
      throw ApiException.badRequest(
          "INVALID_CLIENT_MESSAGE_ID",
          "clientMessageId cannot exceed " + MAX_CLIENT_MESSAGE_ID_LENGTH + " characters."
      );
    }
    if (!SAFE_CLIENT_MESSAGE_ID.matcher(trimmed).matches()) {
      throw ApiException.badRequest(
          "INVALID_CLIENT_MESSAGE_ID",
          "clientMessageId may only contain letters, digits, '.', '_', ':', and '-'."
      );
    }
    return trimmed;
  }

  public static String validateMessageType(String rawType) {
    if (rawType == null || rawType.isBlank()) {
      return "text";
    }
    String normalized = rawType.trim().toLowerCase(Locale.ROOT);
    if (!"text".equals(normalized)) {
      throw ApiException.badRequest("UNSUPPORTED_MESSAGE_TYPE", "Only plain text messages are supported.");
    }
    return "text";
  }

  public static String validateReactionEmoji(String rawEmoji) {
    if (rawEmoji == null || rawEmoji.isBlank()) {
      throw ApiException.badRequest("INVALID_REACTION", "Reaction emoji is required.");
    }
    String trimmed = rawEmoji.trim();
    if ("\u2764".equals(trimmed)) {
      trimmed = "❤️";
    }
    if (!ALLOWED_REACTION_SET.contains(trimmed)) {
      throw ApiException.badRequest(
          "UNSUPPORTED_REACTION",
          "Unsupported reaction. Allowed reactions: " + String.join(" ", ALLOWED_REACTIONS)
      );
    }
    return trimmed;
  }

  public static String validateReactionAction(String rawAction) {
    if (rawAction == null || rawAction.isBlank()) {
      return "toggle";
    }
    String norm = rawAction.trim().toLowerCase(Locale.ROOT);
    if ("set".equals(norm) || "add".equals(norm) || "remove".equals(norm) || "toggle".equals(norm)) {
      return norm;
    }
    throw ApiException.badRequest(
        "INVALID_REACTION_ACTION",
        "Reaction action must be set, remove, toggle, or add."
    );
  }

  public static String validateDeleteScope(String rawScope) {
    if (rawScope == null || rawScope.isBlank()) {
      throw ApiException.badRequest("INVALID_DELETE_SCOPE", "scope must be 'me' or 'everyone'.");
    }
    String norm = rawScope.trim().toLowerCase(Locale.ROOT);
    if ("me".equals(norm) || "everyone".equals(norm)) {
      return norm;
    }
    throw ApiException.badRequest("INVALID_DELETE_SCOPE", "scope must be 'me' or 'everyone'.");
  }

  public static String validateInboxScope(String rawScope) {
    if (rawScope == null || rawScope.isBlank()) {
      return "active";
    }
    String norm = rawScope.trim().toLowerCase(Locale.ROOT);
    if ("active".equals(norm) || "archived".equals(norm) || "all".equals(norm)) {
      return norm;
    }
    throw ApiException.badRequest("INVALID_INBOX_SCOPE", "scope must be 'active', 'archived', or 'all'.");
  }

  public static String normalizeSearchQuery(String rawQ) {
    if (rawQ == null) {
      return "";
    }
    String trimmed = rawQ.trim();
    return trimmed.length() > 80 ? trimmed.substring(0, 80) : trimmed;
  }

  public static String buildPreview(String validatedBody) {
    if (validatedBody == null || validatedBody.isEmpty()) {
      return "";
    }
    String singleLine = validatedBody.replace('\n', ' ').replace('\t', ' ').trim();
    if (singleLine.length() <= MAX_PREVIEW_LENGTH) {
      return singleLine;
    }
    int cut = MAX_PREVIEW_LENGTH - 3;
    if (cut > 0 && Character.isHighSurrogate(singleLine.charAt(cut - 1))) {
      cut -= 1;
    }
    return singleLine.substring(0, cut) + "...";
  }
}
