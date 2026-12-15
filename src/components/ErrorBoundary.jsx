import React from 'react';

/**
 * Lightweight frontend Error Boundary for route-level render errors
 * or failed dynamic chunk imports (for example, brief offline transitions).
 */
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering issue occurred.'
    };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[UNIMART] ErrorBoundary caught:', error, errorInfo);
  }

  handleRetry = () => {
    this.setState({ hasError: false, errorMessage: '' });
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  handleGoHome = () => {
    this.setState({ hasError: false, errorMessage: '' });
    if (typeof window !== 'undefined') {
      window.location.assign('/');
    }
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            minHeight: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            padding: '2rem',
            background: 'var(--unimart-bg-page, #fafbfc)',
            color: 'var(--unimart-text-primary, #181b20)'
          }}
        >
          <div
            style={{
              width: '56px',
              height: '56px',
              borderRadius: '14px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'var(--unimart-danger-bg, #fee2e2)',
              color: 'var(--unimart-danger, #dc2626)',
              marginBottom: '1rem'
            }}
            aria-hidden="true"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '30px' }}>
              error_outline
            </span>
          </div>
          <h1 style={{ fontSize: '1.45rem', fontWeight: 700, margin: '0 0 0.5rem' }}>
            Something went wrong loading this view
          </h1>
          <p
            style={{
              maxWidth: '460px',
              color: 'var(--unimart-text-muted, #646b79)',
              marginBottom: '1.5rem',
              fontSize: '0.92rem',
              lineHeight: 1.5
            }}
          >
            {this.state.errorMessage}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', justifyContent: 'center' }}>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                background: 'var(--unimart-brand, #70182c)',
                color: '#ffffff',
                border: 'none',
                borderRadius: '999px',
                padding: '0.65rem 1.4rem',
                fontWeight: 600,
                fontSize: '0.9rem',
                cursor: 'pointer'
              }}
            >
              Reload Page
            </button>
            <button
              type="button"
              onClick={this.handleGoHome}
              style={{
                background: 'var(--unimart-bg-surface, #ffffff)',
                color: 'var(--unimart-text-primary, #181b20)',
                border: '1px solid var(--unimart-border-strong, #cbd5e1)',
                borderRadius: '999px',
                padding: '0.65rem 1.4rem',
                fontWeight: 600,
                fontSize: '0.9rem',
                cursor: 'pointer'
              }}
            >
              Return to Marketplace
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
