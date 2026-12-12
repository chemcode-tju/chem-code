#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <unistd.h>

static NSString *const WorkspaceLocationKey = @"WorkspaceLocation";
static NSString *const MainWindowAutosaveName = @"ChemCodeMainWindow";
static NSString *const DesktopBridgeName = @"chemDesktop";

static NSColor *ChemShellBackgroundColor(void) {
    return [NSColor colorWithName:@"ChemShellBackground" dynamicProvider:^NSColor *(NSAppearance *appearance) {
        NSAppearanceName match = [appearance bestMatchFromAppearancesWithNames:@[
            NSAppearanceNameDarkAqua,
            NSAppearanceNameAqua,
        ]];
        if ([match isEqualToString:NSAppearanceNameDarkAqua]) {
            return [NSColor colorWithSRGBRed:0.0905 green:0.0905 blue:0.0905 alpha:1.0];
        }
        return [NSColor colorWithSRGBRed:0.9282 green:0.9349 blue:0.9485 alpha:1.0];
    }];
}

@interface ChemSplashView : NSView
@property (nonatomic, strong) NSProgressIndicator *indicator;
@end

@implementation ChemSplashView

- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    self.wantsLayer = YES;
    self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;

    NSStackView *stack = [[NSStackView alloc] init];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeCenterX;
    stack.spacing = 16;
    stack.translatesAutoresizingMaskIntoConstraints = NO;

    NSImageView *icon = [NSImageView imageViewWithImage:NSApp.applicationIconImage];
    icon.imageScaling = NSImageScaleProportionallyUpOrDown;
    icon.translatesAutoresizingMaskIntoConstraints = NO;
    [NSLayoutConstraint activateConstraints:@[
        [icon.widthAnchor constraintEqualToConstant:64],
        [icon.heightAnchor constraintEqualToConstant:64],
    ]];

    NSProgressIndicator *indicator = [[NSProgressIndicator alloc] init];
    indicator.style = NSProgressIndicatorStyleSpinning;
    indicator.controlSize = NSControlSizeSmall;
    [indicator sizeToFit];
    [indicator startAnimation:nil];
    self.indicator = indicator;

    [stack addArrangedSubview:icon];
    [stack addArrangedSubview:indicator];
    [self addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.centerXAnchor constraintEqualToAnchor:self.centerXAnchor],
        [stack.centerYAnchor constraintEqualToAnchor:self.centerYAnchor],
    ]];
    return self;
}

- (void)drawRect:(NSRect)dirtyRect {
    [ChemShellBackgroundColor() setFill];
    NSRectFill(dirtyRect);
}

- (BOOL)mouseDownCanMoveWindow {
    return YES;
}

@end

@interface ChemWebView : WKWebView
@property (nonatomic, strong) NSEvent *lastMouseDownEvent;
@property (nonatomic) NSTimeInterval lastWebRecovery;
@end

@implementation ChemWebView

- (void)mouseDown:(NSEvent *)event {
    self.lastMouseDownEvent = event;
    [super mouseDown:event];
}

- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
    [super willOpenMenu:menu withEvent:event];
    NSSet<NSString *> *browserItems = [NSSet setWithArray:@[
        @"WKMenuItemIdentifierReload",
        @"WKMenuItemIdentifierGoBack",
        @"WKMenuItemIdentifierGoForward",
        @"WKMenuItemIdentifierOpenLinkInNewWindow",
        @"WKMenuItemIdentifierDownloadLinkedFile",
    ]];
    for (NSInteger index = menu.numberOfItems - 1; index >= 0; index--) {
        NSMenuItem *item = [menu itemAtIndex:index];
        if (item.identifier && [browserItems containsObject:item.identifier]) {
            [menu removeItemAtIndex:index];
        }
    }
    while (menu.numberOfItems > 0 && [menu itemAtIndex:0].isSeparatorItem) {
        [menu removeItemAtIndex:0];
    }
    while (menu.numberOfItems > 0 && [menu itemAtIndex:menu.numberOfItems - 1].isSeparatorItem) {
        [menu removeItemAtIndex:menu.numberOfItems - 1];
    }
    for (NSInteger index = menu.numberOfItems - 1; index > 0; index--) {
        if ([menu itemAtIndex:index].isSeparatorItem && [menu itemAtIndex:index - 1].isSeparatorItem) {
            [menu removeItemAtIndex:index];
        }
    }
}

@end

@interface ChemCode : NSObject <NSApplicationDelegate, NSWindowDelegate, WKUIDelegate,
                               WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSToolbarDelegate>
@property (nonatomic, strong) NSURL *origin;
@property (nonatomic, strong) NSURL *dataDirectory;
@property (nonatomic, strong) NSURL *handshakeDirectory;
@property (nonatomic, strong) NSURL *sharedDirectory;
@property (nonatomic, copy) NSString *token;
@property (nonatomic, strong) NSTask *worker;
@property (nonatomic, strong) NSFileHandle *workerInput;
@property (nonatomic, strong) NSURLSession *readiness;
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) ChemSplashView *splashView;
@property (nonatomic, strong) ChemWebView *webView;
@property (nonatomic, strong) NSMutableArray<NSWindow *> *popups;
@property (nonatomic, strong) NSMapTable<WKDownload *, NSArray<NSURL *> *> *downloads;
@property (nonatomic) BOOL stopping;
@property (nonatomic) BOOL reportedError;
@end

@implementation ChemCode

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    self.popups = [NSMutableArray array];
    self.downloads = [NSMapTable strongToStrongObjectsMapTable];
    self.readiness = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.ephemeralSessionConfiguration];
    self.token = [NSUUID.UUID.UUIDString stringByAppendingString:NSUUID.UUID.UUIDString];
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    NSInteger port = environment[@"CHEM_CODE_DESKTOP_PORT"]
        ? [environment[@"CHEM_CODE_DESKTOP_PORT"] integerValue] : 17895;
    if (port < 1024 || port > 65535) {
        [self startupError:@"本地端口无效。"];
        return;
    }
    self.origin = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld", port]];
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *path = environment[@"CHEM_CODE_DESKTOP_DATA"]
        ?: [NSUserDefaults.standardUserDefaults stringForKey:WorkspaceLocationKey];
    self.dataDirectory = path.length ? [NSURL fileURLWithPath:path isDirectory:YES]
        : [[files URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject
            URLByAppendingPathComponent:@"Chem Code" isDirectory:YES];

    // A managed local web installation owns both listeners. Never start a second writer.
    NSString *agent = [NSHomeDirectory() stringByAppendingPathComponent:
        @"Library/LaunchAgents/com.chem-code.local-web.plist"];
    NSDictionary *job = [NSDictionary dictionaryWithContentsOfFile:agent];
    if (!environment[@"CHEM_CODE_DESKTOP_DATA"] && !environment[@"CHEM_CODE_DESKTOP_PORT"]
        && [job[@"ProgramArguments"] containsObject:@"chemistry_agent.shared_desktop"]) {
        NSString *configured = job[@"EnvironmentVariables"][@"CHEM_CODE_DESKTOP_DATA"];
        if (![configured isEqualToString:self.dataDirectory.path]) {
            [self startupError:@"本机网页版与 Mac 工作区位置不一致，请先核对本机服务配置。"];
            return;
        }
        self.sharedDirectory = [[self.dataDirectory URLByDeletingLastPathComponent]
            URLByAppendingPathComponent:@"Chem Code Shared" isDirectory:YES];
    }
    [self installMenus];
    self.window = [self makeWindowWithSize:NSMakeSize(1280, 820) autosave:MainWindowAutosaveName];
    self.splashView = [[ChemSplashView alloc] initWithFrame:self.window.contentView.bounds];
    [self.window.contentView addSubview:self.splashView];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    if (self.sharedDirectory) {
        [self connectSharedUntil:[NSDate dateWithTimeIntervalSinceNow:30]];
        return;
    }
    NSError *error = nil;
    if (![self startWorker:environment error:&error]) {
        [self startupError:error.localizedDescription];
        return;
    }
    [self checkWorkspaceUntil:[NSDate dateWithTimeIntervalSinceNow:25]];
}

- (NSArray<NSString *> *)loginShellPathsWithEnvironment:(NSDictionary *)environment {
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *shell = environment[@"SHELL"];
    NSSet<NSString *> *posixShells = [NSSet setWithArray:@[@"zsh", @"bash", @"sh"]];
    if (!shell.length || ![files isExecutableFileAtPath:shell] ||
        ![posixShells containsObject:shell.lastPathComponent]) {
        shell = @"/bin/zsh";
    }
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:shell];
    task.arguments = @[@"-lc", @"printf '__CHEM_PATH__%s__CHEM_PATH__' \"$PATH\""];
    NSPipe *stdoutPipe = [NSPipe pipe];
    task.standardInput = [NSFileHandle fileHandleWithNullDevice];
    task.standardOutput = stdoutPipe;
    task.standardError = [NSFileHandle fileHandleWithNullDevice];
    NSError *launchError = nil;
    if (![task launchAndReturnError:&launchError]) return @[];

    NSFileHandle *reader = stdoutPipe.fileHandleForReading;
    __block NSData *output = nil;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        output = [reader readDataToEndOfFile];
        [task waitUntilExit];
        dispatch_semaphore_signal(done);
    });
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC))) != 0) {
        if (task.running) [task terminate];
        return @[];
    }
    if (!output.length) return @[];
    NSString *text = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
    if (!text.length) return @[];
    NSString *marker = @"__CHEM_PATH__";
    NSRange first = [text rangeOfString:marker];
    if (first.location == NSNotFound) return @[];
    NSUInteger start = NSMaxRange(first);
    NSRange second = [text rangeOfString:marker options:0 range:NSMakeRange(start, text.length - start)];
    if (second.location == NSNotFound || second.location <= start) return @[];
    NSString *rawPath = [text substringWithRange:NSMakeRange(start, second.location - start)];
    NSMutableArray<NSString *> *result = [NSMutableArray array];
    for (NSString *entry in [rawPath componentsSeparatedByString:@":"]) {
        if (entry.length) [result addObject:entry];
    }
    return result;
}

- (NSString *)workerPathWithEnvironment:(NSDictionary *)environment home:(NSString *)home {
    NSMutableOrderedSet<NSString *> *ordered = [NSMutableOrderedSet orderedSet];
    NSSet<NSString *> *systemDefaults = [NSSet setWithArray:@[@"/usr/bin", @"/bin", @"/usr/sbin", @"/sbin"]];
    NSMutableArray<NSString *> *inherited = [NSMutableArray array];
    BOOL hasCustomInherited = NO;
    for (NSString *entry in [environment[@"PATH"] ?: @"" componentsSeparatedByString:@":"]) {
        if (!entry.length) continue;
        [inherited addObject:entry];
        if (![systemDefaults containsObject:entry]) hasCustomInherited = YES;
    }
    if (hasCustomInherited) {
        [ordered addObjectsFromArray:inherited];
    }
    [ordered addObjectsFromArray:[self loginShellPathsWithEnvironment:environment]];
    NSArray<NSString *> *fallbacks = @[
        @"/opt/homebrew/bin",
        @"/usr/local/bin",
        [home stringByAppendingPathComponent:@".local/bin"],
        [home stringByAppendingPathComponent:@".npm-global/bin"],
        [home stringByAppendingPathComponent:@".volta/bin"],
        [home stringByAppendingPathComponent:@".cargo/bin"],
        [home stringByAppendingPathComponent:@"Applications/Codex.app/Contents/Resources"],
        @"/Applications/Codex.app/Contents/Resources",
        @"/usr/bin", @"/bin", @"/usr/sbin", @"/sbin",
    ];
    [ordered addObjectsFromArray:fallbacks];
    if (!hasCustomInherited) {
        [ordered addObjectsFromArray:inherited];
    }
    return [ordered.array componentsJoinedByString:@":"];
}

- (BOOL)startWorker:(NSDictionary *)environment error:(NSError **)error {
    NSFileManager *files = NSFileManager.defaultManager;
    if (![files createDirectoryAtURL:self.dataDirectory withIntermediateDirectories:YES
                          attributes:@{NSFilePosixPermissions: @0700} error:error]) return NO;
    self.handshakeDirectory = [files.temporaryDirectory URLByAppendingPathComponent:NSUUID.UUID.UUIDString];
    if (![files createDirectoryAtURL:self.handshakeDirectory withIntermediateDirectories:NO
                          attributes:@{NSFilePosixPermissions: @0700} error:error]) return NO;

    NSURL *log = [self.dataDirectory URLByAppendingPathComponent:@"service.log"];
    NSNumber *size = nil;
    [log getResourceValue:&size forKey:NSURLFileSizeKey error:nil];
    if (size.unsignedLongLongValue > 5000000) {
        NSURL *previous = [self.dataDirectory URLByAppendingPathComponent:@"service.previous.log"];
        [files removeItemAtURL:previous error:nil];
        if (![files moveItemAtURL:log toURL:previous error:error]) return NO;
    }
    if (![files fileExistsAtPath:log.path]) {
        [files createFileAtPath:log.path contents:nil attributes:@{NSFilePosixPermissions: @0600}];
    }
    NSFileHandle *stream = [NSFileHandle fileHandleForWritingToURL:log error:error];
    if (!stream || ![stream seekToEndReturningOffset:NULL error:error]) return NO;

    NSTask *worker = [[NSTask alloc] init];
    worker.executableURL = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"Python/bin/python3.11"];
    worker.arguments = @[@"-I", @"-B", @"-m", @"chemistry_agent.desktop"];
    worker.currentDirectoryURL = self.dataDirectory;
    NSString *home = files.homeDirectoryForCurrentUser.path;
    NSMutableDictionary *child = [environment mutableCopy];
    child[@"PATH"] = [self workerPathWithEnvironment:environment home:home];
    child[@"PYTHONDONTWRITEBYTECODE"] = @"1";
    child[@"CHEM_CODE_DESKTOP_DATA"] = self.dataDirectory.path;
    child[@"CHEM_CODE_DESKTOP_PORT"] = self.origin.port.stringValue;
    child[@"CHEM_CODE_DESKTOP_TOKEN"] = self.token;
    child[@"CHEM_CODE_DESKTOP_READY_FILE"] = [self.handshakeDirectory URLByAppendingPathComponent:@"bound"].path;
    worker.environment = child;
    NSPipe *pipe = [NSPipe pipe];
    worker.standardInput = pipe;
    worker.standardOutput = stream;
    worker.standardError = stream;
    __weak ChemCode *owner = self;
    worker.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{ [owner workerExited]; });
    };
    BOOL started = [worker launchAndReturnError:error];
    [pipe.fileHandleForReading closeAndReturnError:NULL];
    [stream closeAndReturnError:NULL];
    if (started) {
        self.worker = worker;
        self.workerInput = pipe.fileHandleForWriting;
    }
    return started;
}

- (void)connectSharedUntil:(NSDate *)deadline {
    if (self.stopping || self.reportedError) return;
    if (deadline.timeIntervalSinceNow <= 0) {
        [self startupError:@"本机共享服务未就绪。请检查登录项中的 Chem Code 本地服务。"];
        return;
    }
    void (^retry)(void) = ^{
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC),
            dispatch_get_main_queue(), ^{ [self connectSharedUntil:deadline]; });
    };
    NSData *manifest = [NSData dataWithContentsOfURL:
        [self.sharedDirectory URLByAppendingPathComponent:@"ready.json"]];
    NSDictionary *info = manifest ? [NSJSONSerialization JSONObjectWithData:manifest
        options:0 error:NULL] : nil;
    if (![info isKindOfClass:NSDictionary.class]
        || ![info[@"root"] isEqual:self.dataDirectory.path]
        || ![info[@"identity"] isKindOfClass:NSString.class]
        || [info[@"identity"] length] < 24) {
        retry();
        return;
    }
    // Verify the listening instance before sending the private launch header.
    NSURLRequest *request = [NSURLRequest requestWithURL:
        [self.origin URLByAppendingPathComponent:@"__desktop/identity"]
        cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    [[self.readiness dataTaskWithRequest:request completionHandler:
        ^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (error || ![body isEqualToData:[info[@"identity"] dataUsingEncoding:NSUTF8StringEncoding]]) {
                retry();
                return;
            }
            NSString *key = [NSString stringWithContentsOfURL:
                [self.sharedDirectory URLByAppendingPathComponent:@"native.key"]
                encoding:NSUTF8StringEncoding error:NULL];
            self.token = [key stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (self.token.length < 32) {
                [self startupError:@"无法读取本机共享服务的连接凭据。"];
                return;
            }
            [self checkWorkspaceUntil:deadline];
        });
    }] resume];
}

- (void)openLocalBrowser:(id)sender {
    if (!self.sharedDirectory || !self.webView) return;
    NSMutableURLRequest *request = [[self launchRequest:@"__desktop/ticket"] mutableCopy];
    request.HTTPMethod = @"POST";
    [[self.readiness dataTaskWithRequest:request completionHandler:
        ^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSString *ticket = body ? [[NSString alloc] initWithData:body encoding:NSASCIIStringEncoding] : nil;
            NSCharacterSet *valid = [NSCharacterSet characterSetWithCharactersInString:
                @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"];
            if (error || [(NSHTTPURLResponse *)response statusCode] != 200 || ticket.length != 43
                || [ticket rangeOfCharacterFromSet:valid.invertedSet].location != NSNotFound) {
                [self showLocationMessage:@"无法连接本机网页版，请稍后重试。"];
                return;
            }
            NSString *url = [@"http://127.0.0.1:8768/__pair#" stringByAppendingString:ticket];
            [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]];
        });
    }] resume];
}

- (NSURLRequest *)launchRequest:(NSString *)endpoint {
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:
        [self.origin URLByAppendingPathComponent:endpoint]
        cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:2];
    [request setValue:self.token forHTTPHeaderField:@"X-Chem-Code-Launch"];
    return request;
}

- (void)checkWorkspaceUntil:(NSDate *)deadline {
    if (self.stopping || (!self.sharedDirectory && !self.worker.running)) return;
    if (deadline.timeIntervalSinceNow <= 0) {
        [self startupError:@"本地服务启动超时。"];
        return;
    }
    if (!self.sharedDirectory && ![NSFileManager.defaultManager fileExistsAtPath:
            [self.handshakeDirectory URLByAppendingPathComponent:@"bound"].path]) {
        [self retryWorkspaceUntil:deadline];
        return;
    }
    [[self.readiness dataTaskWithRequest:[self launchRequest:@"__desktop/ready"]
        completionHandler:^(NSData *body, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.stopping || (!self.sharedDirectory && !self.worker.running)) return;
            NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
            if (!error && http.statusCode == 200 && [body isEqualToData:[@"ready" dataUsingEncoding:NSUTF8StringEncoding]]) {
                [self removeHandshake];
                WKWebViewConfiguration *configuration = [self workspaceWebConfiguration];
                if (!configuration) return;
                self.webView = [self makeWebView:configuration forWindow:self.window];
                self.webView.translatesAutoresizingMaskIntoConstraints = NO;
                if (self.splashView) {
                    [self.window.contentView addSubview:self.webView positioned:NSWindowBelow relativeTo:self.splashView];
                } else {
                    [self.window.contentView addSubview:self.webView];
                }
                NSView *content = self.window.contentView;
                NSLayoutGuide *layout = self.window.contentLayoutGuide;
                [NSLayoutConstraint activateConstraints:@[
                    [self.webView.topAnchor constraintEqualToAnchor:layout.topAnchor],
                    [self.webView.leadingAnchor constraintEqualToAnchor:content.leadingAnchor],
                    [self.webView.trailingAnchor constraintEqualToAnchor:content.trailingAnchor],
                    [self.webView.bottomAnchor constraintEqualToAnchor:content.bottomAnchor],
                ]];
                [self.webView loadRequest:[self launchRequest:@"__desktop/start"]];
            } else {
                [self retryWorkspaceUntil:deadline];
            }
        });
    }] resume];
}

- (void)retryWorkspaceUntil:(NSDate *)deadline {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [self checkWorkspaceUntil:deadline];
    });
}

- (void)removeHandshake {
    if (self.handshakeDirectory) {
        [NSFileManager.defaultManager removeItemAtURL:self.handshakeDirectory error:nil];
        self.handshakeDirectory = nil;
    }
}

- (void)dismissSplash {
    if (!self.splashView) return;
    ChemSplashView *splash = self.splashView;
    self.splashView = nil;
    [splash.indicator stopAnimation:nil];
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.14;
        splash.animator.alphaValue = 0.0;
    } completionHandler:^{
        [splash removeFromSuperview];
    }];
}

- (void)workerExited {
    [self removeHandshake];
    [self.workerInput closeFile];
    self.workerInput = nil;
    self.worker = nil;
    if (self.stopping) {
        [NSApp replyToApplicationShouldTerminate:YES];
    } else {
        [self startupError:[NSString stringWithFormat:@"本地服务已退出。若端口 %@ 已被占用，请查看日志。", self.origin.port]];
    }
}

- (void)startupError:(NSString *)detail {
    if (self.reportedError) return;
    self.reportedError = YES;
    [self removeHandshake];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"Chem Code 无法运行";
    alert.informativeText = detail ?: @"本地服务未能启动。";
    [alert addButtonWithTitle:@"退出"];
    if (self.dataDirectory) [alert addButtonWithTitle:@"查看日志"];
    if ([alert runModal] == NSAlertSecondButtonReturn) {
        [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:
            @[[self.dataDirectory URLByAppendingPathComponent:@"service.log"]]];
    }
    [NSApp terminate:nil];
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    NSTask *worker = self.worker;
    if (!worker.running) return NSTerminateNow;
    self.stopping = YES;
    [self.workerInput closeFile];
    self.workerInput = nil;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (worker.running) kill(worker.processIdentifier, SIGKILL);
    });
    return NSTerminateLater;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    [self.window makeKeyAndOrderFront:nil];
    return YES;
}

- (NSWindow *)makeWindowWithSize:(NSSize)size autosave:(NSString *)autosaveName {
    NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
        | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        | NSWindowStyleMaskFullSizeContentView;
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
        styleMask:mask backing:NSBackingStoreBuffered defer:NO];
    window.contentMinSize = NSMakeSize(390, 520);
    window.title = @"Chem Code";
    BOOL main = autosaveName.length > 0;
    window.titleVisibility = main ? NSWindowTitleVisible : NSWindowTitleHidden;
    window.titlebarAppearsTransparent = YES;
    window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:main ? @"ChemCodeWorkbench" : @"ChemCodeUnifiedToolbar"];
    toolbar.allowsUserCustomization = NO;
    toolbar.displayMode = NSToolbarDisplayModeIconOnly;
    if (main) toolbar.delegate = self;
    window.toolbar = toolbar;
    window.toolbarStyle = main ? NSWindowToolbarStyleUnified : NSWindowToolbarStyleUnifiedCompact;
    window.backgroundColor = ChemShellBackgroundColor();
    window.movableByWindowBackground = NO;
    window.collectionBehavior |= NSWindowCollectionBehaviorFullScreenPrimary;
    window.releasedWhenClosed = NO;
    window.delegate = self;
    if (autosaveName.length) {
        if (![window setFrameUsingName:autosaveName]) [window center];
        window.frameAutosaveName = autosaveName;
    } else {
        [window center];
    }
    return window;
}

- (void)chromeMetricsForWindow:(NSWindow *)window
                fullscreenHint:(NSNumber *)fullscreenHint
            trafficLightsRight:(CGFloat *)rightOut
                titlebarHeight:(CGFloat *)heightOut
                    fullscreen:(BOOL *)fullscreenOut {
    BOOL fullscreen = fullscreenHint ? fullscreenHint.boolValue
        : ((window.styleMask & NSWindowStyleMaskFullScreen) != 0);
    CGFloat right = 0;
    CGFloat height = 44;
    if (!fullscreen && window) {
        [window layoutIfNeeded];
        NSRect bounds = window.contentView.bounds;
        NSRect layout = window.contentLayoutRect;
        CGFloat topInset = NSHeight(bounds) - NSMaxY(layout);
        if (topInset > height) height = ceil(topInset);
        NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
        NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
        if (closeBtn && zoomBtn && !zoomBtn.hidden) {
            NSRect closeRect = [closeBtn convertRect:closeBtn.bounds toView:nil];
            NSRect zoomRect = [zoomBtn convertRect:zoomBtn.bounds toView:nil];
            right = ceil(MAX(NSMaxX(closeRect), NSMaxX(zoomRect)));
        } else {
            right = 66;
        }
    }
    if (rightOut) *rightOut = right;
    if (heightOut) *heightOut = height;
    if (fullscreenOut) *fullscreenOut = fullscreen;
}

- (NSString *)metricsScriptForWindow:(NSWindow *)window fullscreenHint:(NSNumber *)fullscreenHint {
    CGFloat right = 0, height = 44;
    BOOL fullscreen = NO;
    [self chromeMetricsForWindow:window fullscreenHint:fullscreenHint
              trafficLightsRight:&right titlebarHeight:&height fullscreen:&fullscreen];
    return [NSString stringWithFormat:
        @"(() => {"
         "const r = document.documentElement;"
         "r.dataset.desktop = 'macos';"
         "r.dataset.appkit = '%d';"
         "r.dataset.desktopFullscreen = '%d';"
         "r.style.setProperty('--desktop-traffic-lights-right', '%dpx');"
         "r.style.setProperty('--desktop-titlebar-height', '%dpx');"
         "})();",
        window == self.window ? 1 : 0, fullscreen ? 1 : 0, (int)lround(right), (int)lround(height)];
}

- (ChemWebView *)webViewForWindow:(NSWindow *)window {
    if (!window) return nil;
    if ([window.contentView isKindOfClass:ChemWebView.class]) return (ChemWebView *)window.contentView;
    for (NSView *subview in window.contentView.subviews) {
        if ([subview isKindOfClass:ChemWebView.class]) return (ChemWebView *)subview;
    }
    return nil;
}

- (void)syncChromeMetricsForWindow:(NSWindow *)window fullscreenHint:(NSNumber *)fullscreenHint {
    ChemWebView *webView = [self webViewForWindow:window];
    if (!webView || (window == self.window && fullscreenHint == nil && !self.splashView)) return;
    [webView evaluateJavaScript:[self metricsScriptForWindow:window fullscreenHint:fullscreenHint] completionHandler:nil];
}

- (void)syncChromeMetricsForWindow:(NSWindow *)window {
    [self syncChromeMetricsForWindow:window fullscreenHint:nil];
}

- (ChemWebView *)makeWebView:(WKWebViewConfiguration *)configuration forWindow:(NSWindow *)window {
    ChemWebView *view = [[ChemWebView alloc] initWithFrame:NSZeroRect configuration:configuration];
    view.navigationDelegate = self;
    view.UIDelegate = self;
    view.allowsBackForwardNavigationGestures = NO;
    view.underPageBackgroundColor = window.backgroundColor;
    return view;
}

- (WKWebViewConfiguration *)workspaceWebConfiguration {
    NSURL *marker = [self.dataDirectory URLByAppendingPathComponent:@"webkit-store-id"];
    NSError *error = nil;
    NSString *stored = [NSString stringWithContentsOfURL:marker encoding:NSUTF8StringEncoding error:&error];
    NSUUID *identifier = stored ? [[NSUUID alloc] initWithUUIDString:stored] : nil;
    if (!identifier && error.code == NSFileReadNoSuchFileError) {
        identifier = NSUUID.UUID;
        if (![identifier.UUIDString writeToURL:marker atomically:YES encoding:NSUTF8StringEncoding error:&error]) {
            [self startupError:error.localizedDescription];
            return nil;
        }
    }
    if (!identifier) {
        [self startupError:@"无法读取当前工作区的浏览器数据标识。"];
        return nil;
    }
    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:identifier];
    WKUserContentController *controller = [[WKUserContentController alloc] init];
    [controller addScriptMessageHandler:self name:DesktopBridgeName];
    WKUserScript *chromeScript = [[WKUserScript alloc]
        initWithSource:[self metricsScriptForWindow:self.window fullscreenHint:nil]
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart
        forMainFrameOnly:YES];
    [controller addUserScript:chromeScript];
    configuration.userContentController = controller;
    return configuration;
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.name isEqualToString:DesktopBridgeName]) return;
    if (![message.body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *payload = (NSDictionary *)message.body;
    NSString *action = [payload[@"action"] isKindOfClass:NSString.class] ? payload[@"action"] : nil;
    NSWindow *targetWindow = message.webView.window ?: self.window;
    if ([action isEqualToString:@"toolbar"]) {
        if (message.webView == self.webView && message.frameInfo.isMainFrame &&
            [self isLocal:message.frameInfo.request.URL] && [payload[@"actions"] isKindOfClass:NSArray.class]) {
            [self updateToolbar:payload];
        }
    } else if ([action isEqualToString:@"drag"]) {
        ChemWebView *webView = [message.webView isKindOfClass:ChemWebView.class] ? (ChemWebView *)message.webView : nil;
        NSEvent *event = webView.lastMouseDownEvent;
        if (targetWindow && event && event.type == NSEventTypeLeftMouseDown && (NSEvent.pressedMouseButtons & 1) != 0) {
            [targetWindow performWindowDragWithEvent:event];
        }
    } else if ([action isEqualToString:@"titlebarDoubleClick"]) {
        if (!targetWindow) return;
        NSString *behavior = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
        if ([behavior isEqualToString:@"Minimize"]) {
            [targetWindow performMiniaturize:nil];
        } else if (![behavior isEqualToString:@"None"]) {
            [targetWindow performZoom:nil];
        }
    } else if ([action isEqualToString:@"theme"]) {
        NSString *mode = [payload[@"mode"] isKindOfClass:NSString.class] ? payload[@"mode"] : @"system";
        if ([mode isEqualToString:@"dark"]) {
            NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        } else if ([mode isEqualToString:@"light"]) {
            NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        } else {
            NSApp.appearance = nil;
        }
        NSColor *shellColor = ChemShellBackgroundColor();
        NSMutableArray<NSWindow *> *windows = [NSMutableArray array];
        if (self.window) [windows addObject:self.window];
        [windows addObjectsFromArray:self.popups];
        for (NSWindow *window in windows) {
            window.backgroundColor = shellColor;
            [self webViewForWindow:window].underPageBackgroundColor = shellColor;
        }
    }
}

- (BOOL)isLocal:(NSURL *)url {
    return [url.scheme isEqual:self.origin.scheme] && [url.host isEqual:self.origin.host]
        && [url.port isEqual:self.origin.port];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    NSURL *url = action.request.URL;
    if ([self isLocal:url] || [@[@"about", @"blob", @"data"] containsObject:url.scheme ?: @""]) {
        decision(action.shouldPerformDownload ? WKNavigationActionPolicyDownload : WKNavigationActionPolicyAllow);
        return;
    }
    if ((action.navigationType == WKNavigationTypeLinkActivated || !action.targetFrame)
        && [@[@"http", @"https", @"mailto"] containsObject:url.scheme ?: @""]) {
        [NSWorkspace.sharedWorkspace openURL:url];
    }
    decision(WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
        decisionHandler:(void (^)(WKNavigationResponsePolicy))decision {
    NSHTTPURLResponse *http = [response.response isKindOfClass:NSHTTPURLResponse.class]
        ? (NSHTTPURLResponse *)response.response : nil;
    BOOL attachment = [[[http valueForHTTPHeaderField:@"Content-Disposition"] lowercaseString]
        hasPrefix:@"attachment"];
    decision(!response.canShowMIMEType || attachment ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    // The worker keeps the workspace alive if macOS reclaims WebKit. Recover
    // the view only, never repeat a chat request or restart the scheduler.
    if (self.stopping || (!self.sharedDirectory && !self.worker.running) || ![view isKindOfClass:ChemWebView.class]) return;
    ChemWebView *webView = (ChemWebView *)view;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (webView.lastWebRecovery && now - webView.lastWebRecovery < 20) {
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"工作区暂时无法显示";
        alert.informativeText = @"本地服务仍在运行。请按 ⌘R 重新载入。";
        [alert beginSheetModalForWindow:view.window completionHandler:nil];
        return;
    }
    webView.lastWebRecovery = now;
    if (view.URL && [self isLocal:view.URL]) [view reload];
    else if (view == self.webView) [view loadRequest:[self launchRequest:@"__desktop/start"]];
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (view.window) [self syncChromeMetricsForWindow:view.window];
    if (view == self.webView && [self isLocal:view.URL] && ![view.URL.path hasPrefix:@"/__desktop/"]) {
        [self dismissSplash];
    }
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation
       withError:(NSError *)error {
    if (view == self.webView && !self.stopping && !view.URL && error.code != NSURLErrorCancelled) {
        [self startupError:error.localizedDescription];
    }
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
        forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    if (![self isLocal:action.request.URL]) return nil;
    NSWindow *window = [self makeWindowWithSize:NSMakeSize(920, 640) autosave:nil];
    ChemWebView *child = [self makeWebView:configuration forWindow:window];
    child.frame = window.contentView.bounds;
    child.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [window.contentView addSubview:child];
    [self.popups addObject:window];
    [window makeKeyAndOrderFront:nil];
    [self syncChromeMetricsForWindow:window];
    return child;
}

- (void)windowWillClose:(NSNotification *)notification {
    [self.popups removeObjectIdenticalTo:notification.object];
}

- (void)windowDidResize:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object];
}

- (void)windowWillEnterFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@YES];
}

- (void)windowDidEnterFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@YES];
}

- (void)windowWillExitFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@NO];
}

- (void)windowDidExitFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@NO];
}

- (void)webViewDidClose:(WKWebView *)view {
    if (view != self.webView) [view.window close];
}

- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completion {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = !parameters.allowsDirectories;
    [panel beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        completion(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)view runJavaScriptConfirmPanelWithMessage:(NSString *)message
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completion {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        completion(result == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)view navigationAction:(WKNavigationAction *)action didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)webView:(WKWebView *)view navigationResponse:(WKNavigationResponse *)response didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
        suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))completion {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = filename;
    NSWindow *window = NSApp.keyWindow ?: self.window;
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) {
            completion(nil);
            return;
        }
        NSError *error = nil;
        NSURL *directory = [NSFileManager.defaultManager URLForDirectory:NSItemReplacementDirectory
            inDomain:NSUserDomainMask appropriateForURL:panel.URL create:YES error:&error];
        if (!directory) {
            [NSApp presentError:error];
            completion(nil);
            return;
        }
        NSURL *source = [directory URLByAppendingPathComponent:@"download"];
        [self.downloads setObject:@[directory, source, panel.URL] forKey:download];
        completion(source);
    }];
}

- (void)downloadDidFinish:(WKDownload *)download {
    NSArray<NSURL *> *transfer = [self.downloads objectForKey:download];
    if (!transfer) return;
    NSError *error = nil;
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *source = transfer[1], *destination = transfer[2];
    if ([files fileExistsAtPath:destination.path]) {
        [files replaceItemAtURL:destination withItemAtURL:source backupItemName:nil
                       options:0 resultingItemURL:NULL error:&error];
    } else {
        [files moveItemAtURL:source toURL:destination error:&error];
    }
    [files removeItemAtURL:transfer[0] error:nil];
    [self.downloads removeObjectForKey:download];
    if (error) [NSApp presentError:error];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData {
    NSURL *directory = [self.downloads objectForKey:download].firstObject;
    if (directory) [NSFileManager.defaultManager removeItemAtURL:directory error:nil];
    [self.downloads removeObjectForKey:download];
    if (error.code != NSURLErrorCancelled) [NSApp presentError:error];
}

// Keep native controls and the window title in sync with the one active web
// workspace. Option values cross WebKit as typed arguments, never as source.
- (NSDictionary<NSString *, NSString *> *)toolbarSymbols {
    return @{
        @"toggle-sidebar": @"sidebar.left", @"new-chat": @"square.and.pencil",
        @"tools-toggle": @"sidebar.right", @"research-new": @"square.and.pencil",
        @"new-note": @"note.text.badge.plus", @"research-reload": @"arrow.clockwise",
        @"queue-refresh": @"arrow.clockwise", @"wake-refresh": @"arrow.clockwise",
        @"job-board-refresh": @"arrow.clockwise"
    };
}

- (NSArray<NSToolbarItemIdentifier> *)toolbarAllowedItemIdentifiers:(NSToolbar *)toolbar {
    return [self.toolbarSymbols.allKeys arrayByAddingObjectsFromArray:@[
        NSToolbarFlexibleSpaceItemIdentifier, @"queue-host", @"job-board-host", @"wake-scope"
    ]];
}

- (NSArray<NSToolbarItemIdentifier> *)toolbarDefaultItemIdentifiers:(NSToolbar *)toolbar {
    return @[NSToolbarFlexibleSpaceItemIdentifier];
}

- (NSToolbarItem *)toolbar:(NSToolbar *)toolbar itemForItemIdentifier:(NSString *)key
 willBeInsertedIntoToolbar:(BOOL)flag {
    NSString *symbol = self.toolbarSymbols[key];
    NSToolbarItem *item;
    if (symbol) {
        item = [[NSToolbarItem alloc] initWithItemIdentifier:key];
        item.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil];
        item.navigational = [key isEqualToString:@"toggle-sidebar"];
        item.target = self;
        item.action = @selector(toolbarCommand:);
    } else {
        item = [[NSMenuToolbarItem alloc] initWithItemIdentifier:key];
    }
    item.bordered = YES;
    item.autovalidates = NO;
    return item;
}

- (void)configureScope:(NSMenuToolbarItem *)item data:(NSDictionary *)data {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:data[@"label"]];
    menu.autoenablesItems = NO;
    NSString *current = data[@"label"];
    for (NSDictionary *choice in data[@"choices"]) {
        NSMenuItem *option = [menu addItemWithTitle:choice[@"text"] action:@selector(chooseScope:) keyEquivalent:@""];
        option.target = self;
        option.enabled = ![choice[@"disabled"] boolValue];
        option.representedObject = @[item.itemIdentifier, choice[@"value"]];
        if ([choice[@"checked"] boolValue]) {
            current = option.title;
            option.state = NSControlStateValueOn;
        }
    }
    item.menu = menu;
    item.label = data[@"label"];
    item.toolTip = current;
    if (!current.length) current = data[@"label"];
    item.title = current.length > 18
        ? [[current substringWithRange:[current rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, 16)]]
            stringByAppendingString:@"…"] : current;
}

- (void)updateToolbar:(NSDictionary *)state {
    NSToolbar *toolbar = self.window.toolbar;
    NSString *scopeID = @{@"monitor":@"queue-host", @"tasks":@"wake-scope",
                          @"board":@"job-board-host"}[state[@"workspace"]];
    NSMutableArray *ids = [NSMutableArray arrayWithObject:NSToolbarFlexibleSpaceItemIdentifier];
    NSMutableDictionary *models = [NSMutableDictionary dictionary];
    if (scopeID && [state[@"scope"] isKindOfClass:NSDictionary.class]) {
        [ids addObject:scopeID];
        models[scopeID] = state[@"scope"];
    }
    for (NSDictionary *action in state[@"actions"]) {
        NSString *key = action[@"id"];
        if (!self.toolbarSymbols[key] || models[key]) continue;
        models[key] = action;
        if ([key isEqualToString:@"toggle-sidebar"]) [ids insertObject:key atIndex:0];
        else [ids addObject:key];
    }
    if (![[toolbar.items valueForKey:@"itemIdentifier"] isEqualToArray:ids]) {
        while (toolbar.items.count) [toolbar removeItemAtIndex:toolbar.items.count - 1];
        for (NSString *key in ids) [toolbar insertItemWithItemIdentifier:key atIndex:toolbar.items.count];
    }
    self.window.title = [state[@"title"] length] ? state[@"title"] : @"Chem Code";
    for (NSToolbarItem *item in toolbar.items) {
        NSDictionary *model = models[item.itemIdentifier];
        if (!model) continue;
        if ([item isKindOfClass:NSMenuToolbarItem.class]) {
            [self configureScope:(NSMenuToolbarItem *)item data:model];
        } else {
            item.label = model[@"label"];
            item.toolTip = item.label;
        }
        item.enabled = ![state[@"blocked"] boolValue] && ![model[@"disabled"] boolValue];
    }
}

- (void)toolbarCommand:(NSToolbarItem *)sender {
    [self runDesktopCommand:sender.itemIdentifier fallbackPath:nil];
}

- (void)chooseScope:(NSMenuItem *)sender {
    NSArray *choice = sender.representedObject;
    [self sendCommand:choice.firstObject choice:choice.lastObject fallbackPath:nil];
}

- (void)goToWorkspace:(NSMenuItem *)sender {
    [self runDesktopCommand:sender.representedObject fallbackPath:nil];
}

- (void)toggleInspector:(id)sender {
    [self runDesktopCommand:@"tools-toggle" fallbackPath:nil];
}

- (ChemWebView *)activeWebView {
    ChemWebView *keyView = [self webViewForWindow:NSApp.keyWindow];
    return keyView ?: self.webView;
}

- (void)runDesktopCommand:(NSString *)command fallbackPath:(NSString *)fallbackPath {
    [self sendCommand:command choice:@"" fallbackPath:fallbackPath];
}

- (void)sendCommand:(NSString *)command choice:(NSString *)choice fallbackPath:(NSString *)fallbackPath {
    [self.window makeKeyAndOrderFront:nil];
    if (!self.webView) return;
    [self.webView callAsyncJavaScript:@"return Boolean(window.__chemDesktopCommand?.(command, choice))"
        arguments:@{@"command":command, @"choice":choice} inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
        if ((!result || ![result boolValue]) && fallbackPath.length) {
            NSURL *url = [self.origin URLByAppendingPathComponent:fallbackPath];
            [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
        }
    }];
}

- (void)showSettings:(id)sender {
    [self runDesktopCommand:@"settings" fallbackPath:@"settings"];
}

- (void)newConversation:(id)sender {
    [self runDesktopCommand:@"new-chat" fallbackPath:@""];
}

- (void)toggleSidebar:(id)sender {
    [self runDesktopCommand:@"toggle-sidebar" fallbackPath:nil];
}

- (void)reloadPage:(id)sender {
    [[self activeWebView] reload];
}

- (void)zoomIn:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (!view) return;
    view.pageZoom = MIN(1.6, round((view.pageZoom + 0.1) * 10.0) / 10.0);
}

- (void)zoomOut:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (!view) return;
    view.pageZoom = MAX(0.7, round((view.pageZoom - 0.1) * 10.0) / 10.0);
}

- (void)zoomReset:(id)sender {
    ChemWebView *view = [self activeWebView];
    if (view) view.pageZoom = 1.0;
}

- (void)showData:(id)sender {
    if (self.dataDirectory) [NSWorkspace.sharedWorkspace openURL:self.dataDirectory];
}

- (void)chooseDataLocation:(id)sender {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = NO;
    panel.canChooseDirectories = YES;
    panel.canCreateDirectories = YES;
    panel.prompt = @"选择上一级文件夹";
    panel.directoryURL = [self.dataDirectory URLByDeletingLastPathComponent];
    panel.message = @"下次打开时，Chem Code 会使用所选文件夹里的独立工作区。现有数据会留在原位置。";
    [self.window makeKeyAndOrderFront:nil];
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) return;
        NSFileManager *files = NSFileManager.defaultManager;
        NSURL *location = [[panel.URL URLByAppendingPathComponent:@"Chem Code" isDirectory:YES]
            URLByResolvingSymlinksInPath];
        for (NSString *component in location.pathComponents) {
            if ([component caseInsensitiveCompare:@"archive"] == NSOrderedSame) {
                [self showLocationMessage:@"请选择 archive 目录之外的位置。"];
                return;
            }
        }
        NSError *error = nil;
        if (![files createDirectoryAtURL:location withIntermediateDirectories:YES
                              attributes:@{NSFilePosixPermissions: @0700} error:&error]) {
            [NSApp presentError:error];
            return;
        }
        NSDictionary *attributes = [files attributesOfItemAtPath:location.path error:&error];
        if (!attributes) {
            [NSApp presentError:error];
            return;
        }
        if ([attributes[NSFileOwnerAccountID] unsignedIntValue] != getuid()
            || ([attributes[NSFilePosixPermissions] unsignedIntValue] & 0077) != 0) {
            [self showLocationMessage:@"请选择当前 macOS 用户独占的文件夹。"];
            return;
        }
        [NSUserDefaults.standardUserDefaults setObject:location.path forKey:WorkspaceLocationKey];
        [self showLocationMessage:@"新位置已保存，下次打开 Chem Code 时生效。"];
    }];
}

- (void)restoreDataLocation:(id)sender {
    [NSUserDefaults.standardUserDefaults removeObjectForKey:WorkspaceLocationKey];
    [self showLocationMessage:@"下次打开时使用「应用程序支持」里的默认工作区。"];
}

- (void)showLocationMessage:(NSString *)message {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert beginSheetModalForWindow:self.window completionHandler:nil];
}

- (NSMenu *)addMenu:(NSString *)title to:(NSMenu *)bar {
    NSMenuItem *item = [[NSMenuItem alloc] init];
    item.submenu = [[NSMenu alloc] initWithTitle:title];
    [bar addItem:item];
    return item.submenu;
}

- (void)installMenus {
    NSMenu *bar = [[NSMenu alloc] init];
    NSMenu *app = [self addMenu:@"Chem Code" to:bar];
    [app addItemWithTitle:@"关于 Chem Code" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"设置…" action:@selector(showSettings:) keyEquivalent:@","].target = self;
    [app addItemWithTitle:@"打开数据目录" action:@selector(showData:) keyEquivalent:@""].target = self;
    if (!self.sharedDirectory) {
        [app addItemWithTitle:@"更改工作区位置…" action:@selector(chooseDataLocation:) keyEquivalent:@""].target = self;
        [app addItemWithTitle:@"恢复默认工作区位置" action:@selector(restoreDataLocation:) keyEquivalent:@""].target = self;
    }
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"隐藏 Chem Code" action:@selector(hide:) keyEquivalent:@"h"].target = NSApp;
    NSMenuItem *hideOthers = [app addItemWithTitle:@"隐藏其他" action:@selector(hideOtherApplications:) keyEquivalent:@"h"];
    hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    hideOthers.target = NSApp;
    [app addItemWithTitle:@"全部显示" action:@selector(unhideAllApplications:) keyEquivalent:@""].target = NSApp;
    [app addItem:NSMenuItem.separatorItem];
    [app addItemWithTitle:@"退出 Chem Code" action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenu *file = [self addMenu:@"文件" to:bar];
    [file addItemWithTitle:@"新建对话" action:@selector(newConversation:) keyEquivalent:@"n"].target = self;
    if (self.sharedDirectory) {
        [file addItemWithTitle:@"在浏览器中打开" action:@selector(openLocalBrowser:) keyEquivalent:@""].target = self;
    }
    [file addItem:NSMenuItem.separatorItem];
    [file addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];

    NSMenu *edit = [self addMenu:@"编辑" to:bar];
    [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"重做" action:@selector(redo:) keyEquivalent:@"z"].keyEquivalentModifierMask =
        NSEventModifierFlagCommand | NSEventModifierFlagShift;
    [edit addItem:NSMenuItem.separatorItem];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];

    NSMenu *view = [self addMenu:@"显示" to:bar];
    [view addItemWithTitle:@"切换侧边栏" action:@selector(toggleSidebar:) keyEquivalent:@"\\"].target = self;
    NSMenuItem *inspector = [view addItemWithTitle:@"切换研究面板" action:@selector(toggleInspector:) keyEquivalent:@"i"];
    inspector.target = self;
    inspector.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [view addItem:NSMenuItem.separatorItem];
    [view addItemWithTitle:@"重新加载" action:@selector(reloadPage:) keyEquivalent:@"r"].target = self;
    [view addItem:NSMenuItem.separatorItem];
    [view addItemWithTitle:@"实际大小" action:@selector(zoomReset:) keyEquivalent:@"0"].target = self;
    [view addItemWithTitle:@"放大" action:@selector(zoomIn:) keyEquivalent:@"+"].target = self;
    [view addItemWithTitle:@"缩小" action:@selector(zoomOut:) keyEquivalent:@"-"].target = self;
    [view addItem:NSMenuItem.separatorItem];
    NSMenuItem *fullScreen = [view addItemWithTitle:@"进入全屏幕" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fullScreen.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;

    NSMenu *go = [self addMenu:@"前往" to:bar];
    NSArray *titles = @[@"对话", @"研究台账", @"作业监控", @"监控任务", @"作业看板", @"科研记忆"];
    NSArray *commands = @[@"chat", @"research", @"monitor", @"tasks", @"board", @"memory"];
    for (NSUInteger idx = 0; idx < titles.count; idx++) {
        NSMenuItem *item = [go addItemWithTitle:titles[idx] action:@selector(goToWorkspace:)
            keyEquivalent:@(idx + 1).stringValue];
        item.target = self;
        item.representedObject = [@"workspace-" stringByAppendingString:commands[idx]];
    }

    NSMenu *windows = [self addMenu:@"窗口" to:bar];
    [windows addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windows addItemWithTitle:@"缩放" action:@selector(performZoom:) keyEquivalent:@""];
    [windows addItem:NSMenuItem.separatorItem];
    [windows addItemWithTitle:@"全部置于顶层" action:@selector(arrangeInFront:) keyEquivalent:@""].target = NSApp;
    NSApp.windowsMenu = windows;
    NSApp.mainMenu = bar;
}

@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        ChemCode *delegate = [[ChemCode alloc] init];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
        app.delegate = nil;
    }
    return 0;
}
