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
    Instant editedAt,
    boolean deletedForEveryone,
    Instant deletedAt,
    Long replyToMessageId,
    long mutationRev,
    Map<String, Object> replyTo,
    List<String> reactions,
    List<String> myReactions,
    Map<String, Integer> reactionCounts
) {
  public MessageRecord(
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
    this(
        id,
        conversationId,
        senderId,
        senderName,
        conversationSeq,
        clientMessageId,
        body,
        createdAt,
        null,
        false,
        null,
        null,
        0L,
        null,
        reactions,
        myReactions,
        reactionCounts
    );
  }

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
        editedAt,
        deletedForEveryone,
        deletedAt,
        replyToMessageId,
        mutationRev,
        replyTo,
        resolvedReactions == null ? List.of() : List.copyOf(resolvedReactions),
        resolvedMyReactions == null ? List.of() : List.copyOf(resolvedMyReactions),
        resolvedCounts == null ? Map.of() : Map.copyOf(resolvedCounts)
    );
  }

  public MessageRecord withReplyTo(Map<String, Object> resolvedReplyTo) {
    return new MessageRecord(
        id,
        conversationId,
        senderId,
        senderName,
        conversationSeq,
        clientMessageId,
        body,
        createdAt,
        editedAt,
        deletedForEveryone,
        deletedAt,
        replyToMessageId,
        mutationRev,
        resolvedReplyTo == null ? null : Map.copyOf(resolvedReplyTo),
        reactions,
        myReactions,
        reactionCounts
    );
  }

  public Map<String, Object> toResponseMap(long viewerUserId, long otherParticipantLastReadSeq) {
    boolean isMine = senderId == viewerUserId;
    boolean isReadByRecipient = isMine && conversationSeq <= otherParticipantLastReadSeq;
    String readReceipt = isMine ? (isReadByRecipient ? "Read" : "Sent") : null;
    boolean isEdited = !deletedForEveryone && editedAt != null;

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
    map.put("body", deletedForEveryone ? "" : body);
    map.put("createdAt", createdAt == null ? null : createdAt.toString());
    map.put("editedAt", isEdited ? editedAt.toString() : null);
    map.put("isEdited", isEdited);
    map.put("deletedForEveryone", deletedForEveryone);
    map.put("deletedAt", deletedForEveryone && deletedAt != null ? deletedAt.toString() : null);
    map.put("mutationRev", mutationRev);
    map.put("replyTo", !deletedForEveryone ? replyTo : null);
    map.put("readReceipt", readReceipt);
    map.put("isReadByRecipient", isMine ? isReadByRecipient : null);
    map.put("reactions", deletedForEveryone || reactions == null ? List.of() : reactions);
    map.put("myReactions", deletedForEveryone || myReactions == null ? List.of() : myReactions);
    map.put("reactionCounts", deletedForEveryone || reactionCounts == null ? Map.of() : reactionCounts);
    return map;
  }
}
