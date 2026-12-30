#import "WindowViews.h"

extern NSString *const WorkspaceLocationKey;

/// One delegate owns the workspace and worker. Window and menu handlers run on the main queue.
@interface ChemCode : NSObject <NSApplicationDelegate>
@property (nonatomic, strong) NSURL *origin;
@property (nonatomic, strong) NSURL *dataDirectory;
@property (nonatomic, strong) NSURL *handshakeDirectory;
@property (nonatomic, strong) NSURL *sharedDirectory;
@property (nonatomic, copy) NSString *restartingIdentity;
@property (nonatomic) BOOL finishPendingWork;
@property (nonatomic) BOOL monitorWake;
@property (nonatomic, strong) NSTask *monitorInstall;
@property (nonatomic) BOOL waitingInBackground;
@property (nonatomic) BOOL needsApproval;
@property (nonatomic, copy) NSString *token;
@property (nonatomic, strong) NSTask *worker;
@property (nonatomic, copy) NSString *workerPath;
@property (nonatomic) BOOL workerWasBackground;
@property (nonatomic, strong) NSFileHandle *workerInput;
@property (nonatomic, strong) NSURLSession *readiness;
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, weak) NSLayoutConstraint *toolbarTitleLimit;
@property (nonatomic, strong) ChemSplashView *splashView;
@property (nonatomic, strong) ChemWebView *webView;
@property (nonatomic, strong) NSMutableArray<NSWindow *> *popups;
@property (nonatomic, strong) NSMapTable<WKDownload *, NSArray<NSURL *> *> *downloads;
@property (nonatomic) BOOL stopping;
@property (nonatomic) BOOL reportedError;

- (void)openPendingWork:(id)sender;
- (void)openLocalBrowser:(id)sender;
- (NSURLRequest *)launchRequest:(NSString *)endpoint;
- (void)checkWorkspaceUntil:(NSDate *)deadline;
- (void)workerExited;
- (void)startLocalWorkerForWake:(BOOL)wake;
- (void)dismissSplash;
- (void)startupError:(NSString *)detail;
- (void)presentStartupError:(NSString *)detail;
- (BOOL)confirmDisconnect:(NSUInteger)count;
@end

@interface ChemCode (WorkspaceWindows) <NSWindowDelegate, WKUIDelegate, WKNavigationDelegate,
                                         WKDownloadDelegate, WKScriptMessageHandler,
                                         WKScriptMessageHandlerWithReply>
- (NSWindow *)makeWindowWithSize:(NSSize)size autosave:(NSString *)autosaveName;
- (ChemWebView *)makeWebView:(WKWebViewConfiguration *)configuration forWindow:(NSWindow *)window;
- (ChemWebView *)webViewForWindow:(NSWindow *)window;
- (WKWebViewConfiguration *)workspaceWebConfiguration;
@end

@interface ChemCode (WorkspaceCommands) <NSToolbarDelegate>
- (void)installMenus;
- (void)showLocationMessage:(NSString *)message;
- (NSDictionary<NSString *, NSString *> *)toolbarSymbols;
- (void)updateToolbar:(NSDictionary *)state;
- (void)fitToolbarItems;
- (void)toolbarCommand:(NSToolbarItem *)sender;
- (void)openChatSummary:(NSButton *)button;
@end
