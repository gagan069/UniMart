package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Authoritative persistent message record with per-conversation monotonic sequence
 * and server-verified sender/reaction/read-receipt projection.
 */
public record MessageRecord(
    long id,
    long conversationId,
    long senderId,
    String senderName,
    long conversationSeq,
    String clientMessageId,
    String body,
    Instant createdAt,
    List<String> reactions,
    List<String> myReactions,
    Map<String, Integer> reactionCounts
) {
  public MessageRecord withReactions(
      List<String> resolvedReactions,
      List<String> resolvedMyReactions,
      Map<String, Integer> resolvedCounts
  ) {
    return new MessageRecord(
        id,
        conversationId,
        senderId,
        senderName,
        conversationSeq,
        clientMessageId,
        body,
        createdAt,
        resolvedReactions == null ? List.of() : List.copyOf(resolvedReactions),
        resolvedMyReactions == null ? List.of() : List.copyOf(resolvedMyReactions),
        resolvedCounts == null ? Map.of() : Map.copyOf(resolvedCounts)
    );
  }

  public Map<String, Object> toResponseMap(long viewerUserId, long otherParticipantLastReadSeq) {
    boolean isMine = senderId == viewerUserId;
    boolean isReadByRecipient = isMine && conversationSeq <= otherParticipantLastReadSeq;
    String readReceipt = isMine ? (isReadByRecipient ? "Read" : "Sent") : null;

    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("conversationId", conversationId);
    map.put("conversation_id", conversationId);
    map.put("senderId", senderId);
    map.put("sender_id", senderId);
    map.put("senderName", senderName);
    map.put("isMine", isMine);
    map.put("conversationSeq", conversationSeq);
    map.put("clientMessageId", clientMessageId);
    map.put("type", "text");
    map.put("body", body);
    map.put("createdAt", createdAt == null ? null : createdAt.toString());
    map.put("readReceipt", readReceipt);
    map.put("isReadByRecipient", isMine ? isReadByRecipient : null);
    map.put("reactions", reactions == null ? List.of() : reactions);
    map.put("myReactions", myReactions == null ? List.of() : myReactions);
    map.put("reactionCounts", reactionCounts == null ? Map.of() : reactionCounts);
    return map;
  }
}
