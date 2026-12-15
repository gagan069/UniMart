import { createContext, useContext } from 'react';

export const ChatContext = createContext(null);
export const ChatSummaryContext = createContext(null);

export function useChat() {
  const context = useContext(ChatContext);
  if (!context) {
    throw new Error('useChat must be used within a ChatProvider');
  }
  return context;
}

export function useChatSummary() {
  const context = useContext(ChatSummaryContext);
  if (!context) {
    throw new Error('useChatSummary must be used within a ChatProvider');
  }
  return context;
}
