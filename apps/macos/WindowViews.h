#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

NSColor *ChemShellBackgroundColor(void);
void ChemSetCanvasColors(id light, id dark);
NSImage *ChemToolbarImage(NSImage *symbol);

@interface ChemSplashView : NSView
@property (nonatomic, strong) NSProgressIndicator *indicator;
@property (nonatomic, strong) NSTextField *status;
@property (nonatomic, strong) NSButton *openCurrent;
@end

@interface ChemWebView : WKWebView
@property (nonatomic, strong) NSEvent *lastMouseDownEvent;
@property (nonatomic) NSTimeInterval lastWebRecovery;
@property (nonatomic) NSUInteger terminalConnections;
@end

// Keep a real window title for Mission Control and the Window menu. The
// toolbar label is its interactive presentation only while a chat is open.
@interface ChemChatTitleButton : NSButton
@end
