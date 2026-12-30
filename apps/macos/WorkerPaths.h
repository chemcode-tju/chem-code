#import <Foundation/Foundation.h>

/// Resolve shell tools before standard fallbacks, keeping an explicit inherited PATH first.
NSArray<NSString *> *ChemLoginShellPaths(NSDictionary *environment);
NSString *ChemWorkerPath(NSDictionary *environment, NSString *home, NSArray<NSString *> *loginPaths);
