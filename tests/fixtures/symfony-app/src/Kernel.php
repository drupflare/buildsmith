<?php

namespace App;

use App\Controller\HomeController;
use Symfony\Bundle\FrameworkBundle\Kernel\MicroKernelTrait;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;
use Symfony\Component\HttpKernel\Kernel as BaseKernel;
use Symfony\Component\Routing\Loader\Configurator\RoutingConfigurator;

class Kernel extends BaseKernel
{
	use MicroKernelTrait;

	protected function configureContainer(ContainerConfigurator $container): void
	{
		$container->extension('framework', [
			'secret' => '%env(APP_SECRET)%',
			'router' => ['utf8' => true],
		]);
	}

	protected function configureRoutes(RoutingConfigurator $routes): void
	{
		$routes->add('home', '/')->controller(HomeController::class);
	}
}
